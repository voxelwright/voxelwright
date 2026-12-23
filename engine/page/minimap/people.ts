// The other players and the player's own parked car on both maps (#2447): where each mark goes, which way it points and
// where its name is written, and the drawing of it. What there is to draw comes from the game (`MapSystemOptions.people`,
// `myCar`); with nobody else here and no car left standing, nothing below is called.
//
// The first half is pure, so that a check runs it without a page (games/voxels-world/test/map-people.mjs).
import { rayOnRoundedRect, wrapAngle } from './helpers.ts'

/** Another player as the maps show them: where they are (metres), which way they face (0 north, a quarter turn east). */
export interface MapPerson { by: string; name: string; colour: string; x: number; z: number; yaw: number; riding: boolean; /** In passive mode (rules/passive.mjs): their mark is half see-through, as they are. */ passive?: boolean }
/** The player's own car where it stands (metres). */
export interface MapCar { x: number; z: number; yaw: number }
/** A place on the corner map that a mark is kept off: the compass pip, another mark. */
export interface Keep { x: number; y: number; r: number }
export type Project = (x: number, z: number) => readonly number[] | null

/** The longest name the maps write, letters. */
export const NAME_MOST = 18
/** A name as the maps write it: what someone typed, on one line, without what cannot be seen or turns the writing round, cut to length. */
export function mapName(typed: unknown, most = NAME_MOST): string {
  const line = typeof typed === 'string' ? typed.slice(0, 200).replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, '').replace(/\s+/gu, ' ').trim() : ''
  const letters = [...line]
  return !letters.length ? 'Someone' : letters.length > most ? `${letters.slice(0, most - 1).join('').trimEnd()}…` : line
}

/** How a mark is turned on a map whose top looks along `camYaw`, clockwise from up. */
export const markTurn = (yaw: number, camYaw: number) => wrapAngle(yaw - camYaw)

/** Where a mark is on the corner map: in the picture at its place, or on the rim and `out`, the way it lies from the player (clockwise from up). */
export interface Spot { x: number; y: number; rim: boolean; out: number }

/**
 * Where something at `(x, z)` goes on the corner map of `w` by `h` px, the player's arrow at `(px, py)` in it and at
 * `(me.x, me.z)` in the world. In the picture it is at its own place. Beyond it, it is on the rim where the straight line
 * to it leaves the picture: the line is looked for on the map as it is drawn, tilt and all, so a mark that goes out of the
 * picture is on the rim just where it went out, and one behind the camera, which has no place in the picture, has a way
 * all the same. It is slid along the rim off what is there already (`keeps`), a little to either side.
 */
export function cornerSpot(project: Project, x: number, z: number, me: { x: number; z: number }, px: number, py: number, camYaw: number, w: number, h: number, inset: number, radius: number, keeps: readonly Keep[], r: number): Spot {
  const at = project(x, z)
  if (at && at[0] >= inset && at[0] <= w - inset && at[1] >= inset && at[1] <= h - inset) return { x: at[0], y: at[1], rim: false, out: 0 }
  const dx = x - me.x, dz = z - me.z, far = Math.hypot(dx, dz)
  let out = far > 1e-6 ? Math.atan2(dx, -dz) - camYaw : 0
  // (A few metres along the way to them is in the picture wherever they are.)
  const step = Math.min(8, far), here = project(me.x, me.z), on = step > 0.5 ? project(me.x + dx / far * step, me.z + dz / far * step) : null
  if (here && on) {
    const sx = on[0] - here[0], sy = on[1] - here[1]
    if (Math.hypot(sx, sy) > 0.05) out = Math.atan2(sx, -sy)
  }
  const spot = (turn: number): Spot => {
    const a = out + turn, [ex, ey] = rayOnRoundedRect(px - inset, py - inset, Math.sin(a), -Math.cos(a), w - inset * 2, h - inset * 2, Math.max(1, radius))
    return { x: ex + inset, y: ey + inset, rim: true, out: a }
  }
  const free = (s: Spot) => keeps.every((k) => Math.hypot(k.x - s.x, k.y - s.y) >= k.r + r)
  const own = spot(0)
  if (free(own)) return { ...own, out: wrapAngle(out) }
  for (let i = 1; i <= 24; i++) for (const side of [1, -1]) {
    const s = spot(side * i * 0.045)
    if (free(s)) return { ...s, out: wrapAngle(out) }
  }
  return { ...own, out: wrapAngle(out) }
}

export type Box = readonly [number, number, number, number]
/** A mark that wants its name written: its middle and half its size, the name's width and height, and where it was written last. */
export interface Named { x: number; y: number; r: number; tw: number; th: number; side?: number }
const over = (a: Box, b: Box) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
/** The places a name may have round its mark, the best first: right, left, under, over, then those a line further off. */
const sides = (n: Named): Box[] => {
  const g = 4, { x, y, r, tw, th } = n, rows: Box[] = []
  const box = (x0: number, y0: number): Box => [x0, y0, x0 + tw, y0 + th]
  rows.push(box(x + r + g, y - th / 2), box(x - r - g - tw, y - th / 2), box(x - tw / 2, y + r + g), box(x - tw / 2, y - r - g - th))
  for (const k of [1, 2]) for (const s of [1, -1]) rows.push(box(x + r + g, y - th / 2 + s * k * (th + 2)), box(x - r - g - tw, y - th / 2 + s * k * (th + 2)))
  return rows
}
/**
 * A place for each name, none left out: the one it had if that is still free, else the first that covers no other name and
 * no mark and is on the map, else the one that covers least. `taken` is what they keep off besides (the map's own cards).
 */
export function placeNames(marks: readonly Named[], w: number, h: number, taken: readonly Box[] = []): { box: Box; side: number }[] {
  const pins = marks.map((m): Box => [m.x - m.r, m.y - m.r, m.x + m.r, m.y + m.r]), put: Box[] = []
  return marks.map((m, i) => {
    const all = sides(m)
    let best = 0, least = Infinity
    const cost = (b: Box) => {
      let c = (m.tw * m.th - over(b, [0, 0, w, h])) * 4
      for (const p of put) c += over(b, p) * 4
      for (let j = 0; j < pins.length; j++) if (j !== i) c += over(b, pins[j]) * 2
      for (const t of taken) c += over(b, t)
      return c
    }
    if (m.side !== undefined && all[m.side] && cost(all[m.side]) < 0.5) best = m.side
    else for (let k = 0; k < all.length && least > 0; k++) { const c = cost(all[k]); if (c < least - 0.5) { least = Math.max(0, c); best = k } }
    put.push(all[best])
    return { box: all[best], side: best }
  })
}

/** How much of the mark of someone in passive mode is seen. */
export const PASSIVE_MARK = 0.5

// ── Drawing. Each mark is its colour inside a pale edge inside a dark one: it stands off a sunlit roof and off a street at night. ──
const INK = '#101519', PALE = '#fffaf0'

/** Strokes the path twice, dark then pale, and fills it. (No shadows and no font: this is drawn over the corner map thirty times a second.) */
const edged = (ctx: CanvasRenderingContext2D, colour: string, line: number) => {
  ctx.lineJoin = 'round'
  ctx.lineWidth = line * 3; ctx.strokeStyle = INK; ctx.stroke()
  ctx.lineWidth = line * 1.35; ctx.strokeStyle = PALE; ctx.stroke()
  ctx.fillStyle = colour; ctx.fill()
}
/** A car seen from above, its nose up, `r` half its length. */
const carShape = (ctx: CanvasRenderingContext2D, r: number, glass: string) => {
  const half = r * 0.56
  ctx.fillStyle = glass
  ctx.beginPath()
  ctx.moveTo(-half * 0.74, -r * 0.2); ctx.lineTo(-half * 0.56, -r * 0.5); ctx.lineTo(half * 0.56, -r * 0.5); ctx.lineTo(half * 0.74, -r * 0.2)
  ctx.closePath(); ctx.fill()
  ctx.beginPath()
  ctx.moveTo(-half * 0.7, r * 0.46); ctx.lineTo(half * 0.7, r * 0.46); ctx.lineTo(half * 0.52, r * 0.68); ctx.lineTo(-half * 0.52, r * 0.68)
  ctx.closePath(); ctx.fill()
}
const carBody = (ctx: CanvasRenderingContext2D, r: number) => { ctx.beginPath(); ctx.roundRect(-r * 0.56, -r, r * 1.12, r * 2, [r * 0.42, r * 0.42, r * 0.24, r * 0.24]) }

/** Another player: an arrow the way they face, or a car if they are in one. */
export function drawPerson(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, turn: number, colour: string, riding: boolean) {
  ctx.save()
  ctx.translate(x, y); ctx.rotate(turn)
  if (riding) {
    carBody(ctx, r * 1.16)
    edged(ctx, colour, Math.max(1, r * 0.17))
    carShape(ctx, r * 1.16, INK)
  } else {
    ctx.beginPath()
    ctx.moveTo(0, -r * 1.14); ctx.lineTo(r * 0.88, r * 0.86); ctx.lineTo(0, r * 0.42); ctx.lineTo(-r * 0.88, r * 0.86)
    ctx.closePath()
    edged(ctx, colour, Math.max(1, r * 0.17))
  }
  ctx.restore()
}

/** Another player beyond the corner map: a drop of their colour on its rim, its point the way they are; a car's windscreen in it if they drive. */
export function drawAway(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, out: number, colour: string, riding: boolean) {
  ctx.save()
  ctx.translate(x, y); ctx.rotate(out)
  ctx.beginPath()
  ctx.arc(0, r * 0.2, r * 0.74, -Math.PI * 0.18, Math.PI * 1.18)
  ctx.lineTo(0, -r * 1.12)
  ctx.closePath()
  edged(ctx, colour, Math.max(1, r * 0.16))
  if (riding) { ctx.beginPath(); ctx.roundRect(-r * 0.26, -r * 0.24, r * 0.52, r * 0.88, r * 0.14); ctx.fillStyle = INK; ctx.fill() }
  ctx.restore()
}

/** The player's own car: a pale car on a dark disc with `ring` round it, as the player's own arrow has. On the rim (`away`) the disc has a point the way it lies. */
export function drawMyCar(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, turn: number, ring: string, away: number | null) {
  ctx.save()
  ctx.translate(x, y)
  if (away !== null) {
    ctx.save(); ctx.rotate(away)
    ctx.beginPath(); ctx.moveTo(-r * 0.6, -r * 0.78); ctx.lineTo(0, -r * 1.5); ctx.lineTo(r * 0.6, -r * 0.78); ctx.closePath()
    ctx.fillStyle = ring; ctx.fill()
    ctx.restore()
  }
  ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2)
  ctx.fillStyle = INK; ctx.fill()
  ctx.lineWidth = Math.max(1.4, r * 0.2); ctx.strokeStyle = ring; ctx.stroke()
  ctx.rotate(turn)
  carBody(ctx, r * 0.68); ctx.fillStyle = PALE; ctx.fill()
  carShape(ctx, r * 0.68, INK)
  ctx.restore()
}
