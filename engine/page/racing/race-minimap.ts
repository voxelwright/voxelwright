// The race's layer over the minimap: a 2D canvas pass the minimap calls after it has drawn its own picture. It draws the
// course's route as a ribbon, the next two checkpoints, the rivals as dots, the police as flashing icons with the cone
// each one sees along, and the shortcut and breaker markers (a marker whose thing is broken is crossed out).
//
// It knows nothing of the map's camera. The caller passes `project`, which puts a world place (metres, x east, z south) on
// the canvas in CSS pixels (or null where the place is behind the camera, as `projectMapPoint` says), with `pxPerMetre`
// for sizes drawn in metres (a vision cone, the ribbon's width), and `bounds`, the visible disc (the round minimap's
// edge): everything drawn is clipped to it, and a point beyond it is skipped, except the next checkpoint, which is
// pinned to the rim as an arrow so it is always pointed at. `time` (seconds, the race's own clock) flashes the police,
// so the layer draws the same frame for the same state. Only the 2D context's path, fill and stroke calls are used.

export interface RacePoint { x: number; z: number }

export interface RaceMapRival extends RacePoint { name?: string; color?: string }
export interface RaceMapCop extends RacePoint {
  /** Heading, clockwise from north (-z), as the camera and minimap use it. */
  yaw: number
  /** How far it sees, metres, and how wide its view is, radians. */
  range: number
  fov: number
  /** Whether it has seen the player: the cone fills and the icon flashes faster. */
  alert: boolean
}
export interface RaceMapMarker extends RacePoint {
  kind: 'shortcut' | 'breaker'
  /** A shortcut gate or breaker that has been smashed is drawn crossed out. */
  broken: boolean
}

export interface RaceMapState {
  /** The course, in order: the ribbon follows it (closed into a loop when `loop`). */
  route: readonly RacePoint[]
  loop: boolean
  checkpoints: readonly RacePoint[]
  /** Index into `checkpoints` of the next one the player must reach; on a `loop` the one after the last is the first. */
  next: number
  rivals: readonly RaceMapRival[]
  cops: readonly RaceMapCop[]
  markers: readonly RaceMapMarker[]
  /** The race's own clock in seconds. */
  time: number
}

export interface RaceMapTransform {
  /** A world place on the canvas, CSS pixels, or null where it cannot be drawn (behind the camera). */
  project(x: number, z: number): readonly [number, number, ...number[]] | null
  /** Canvas pixels in a metre of the world at the map's centre. */
  pxPerMetre: number
  /** The visible disc, or null for a rectangle the caller clips itself. */
  bounds: { cx: number; cy: number; r: number } | null
}

/** The slice of CanvasRenderingContext2D this layer draws with (so a test can stand one in). */
export type RaceMapContext = Pick<CanvasRenderingContext2D,
  'save' | 'restore' | 'clip' | 'beginPath' | 'closePath' | 'moveTo' | 'lineTo' | 'arc' | 'fill' | 'stroke' | 'translate' | 'rotate' | 'setLineDash'
  | 'fillStyle' | 'strokeStyle' | 'lineWidth' | 'lineCap' | 'lineJoin' | 'globalAlpha'>

export interface RaceMapDrawn {
  route: boolean
  checkpoints: number
  /** Whether the next checkpoint was pinned to the rim because it is off the map. */
  pinned: boolean
  rivals: number
  cops: number
  cones: number
  markers: number
}

export const RACE_MAP_COLORS = {
  ribbonEdge: 'rgba(8, 12, 22, 0.85)', ribbon: '#38d0ff', next: '#4cff9a', later: '#ffd25a', rival: '#ff9f43', copRed: '#ff3b4a', copBlue: '#3b7bff',
  shortcut: '#b58cff', breaker: '#ff7ad9', broken: '#8a93a6',
} as const

/** Police flash red and blue: `rate` changes a second; an alert one flashes twice as fast. */
export const COP_FLASH_HZ = 3
export const copFlash = (time: number, alert: boolean) => (Math.floor(Math.max(0, time) * COP_FLASH_HZ * (alert ? 2 : 1)) % 2 === 0 ? 'red' : 'blue')

const inside = (b: RaceMapTransform['bounds'], x: number, y: number, pad = 0) => !b || Math.hypot(x - b.cx, y - b.cy) <= b.r - pad

/** Where a point beyond the rim lands on it, and which way it lies (radians, 0 up, clockwise). */
function pinToRim(b: NonNullable<RaceMapTransform['bounds']>, x: number, y: number, pad: number) {
  const dx = x - b.cx, dy = y - b.cy, d = Math.hypot(dx, dy) || 1
  return { x: b.cx + (dx / d) * (b.r - pad), y: b.cy + (dy / d) * (b.r - pad), angle: Math.atan2(dx, -dy) }
}

/** Draws the race layer. Returns what it drew, for tests and the HUD's own checks. */
export function drawRaceMapLayer(ctx: RaceMapContext, map: RaceMapTransform, race: RaceMapState): RaceMapDrawn {
  const C = RACE_MAP_COLORS
  const drawn: RaceMapDrawn = { route: false, checkpoints: 0, pinned: false, rivals: 0, cops: 0, cones: 0, markers: 0 }
  const at = (p: RacePoint) => map.project(p.x, p.z)
  const rim = map.bounds
  const unit = Math.max(1, Math.min(2, map.pxPerMetre * 4)) // icon size follows the zoom a little, never below readable
  ctx.save()
  if (rim) { ctx.beginPath(); ctx.arc(rim.cx, rim.cy, rim.r, 0, Math.PI * 2); ctx.clip() } // nothing paints beyond the round map's edge
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.setLineDash([])

  // The route: a dark edge under a bright ribbon, so it reads over road and water alike.
  if (race.route.length >= 2) {
    // A point behind the camera breaks the ribbon: the next one starts it again with a moveTo.
    const trace = () => {
      ctx.beginPath()
      let pen = false
      for (const p of race.route) {
        const pt = at(p)
        if (!pt) { pen = false; continue }
        if (pen) ctx.lineTo(pt[0], pt[1]); else ctx.moveTo(pt[0], pt[1])
        pen = true
      }
      if (race.loop && pen) ctx.closePath()
    }
    const width = Math.max(3, Math.min(7, map.pxPerMetre * 12))
    ctx.globalAlpha = 1
    trace(); ctx.strokeStyle = C.ribbonEdge; ctx.lineWidth = width + 3; ctx.stroke()
    trace(); ctx.strokeStyle = C.ribbon; ctx.lineWidth = width; ctx.globalAlpha = 0.9; ctx.stroke()
    ctx.globalAlpha = 1
    drawn.route = true
  }

  // Markers sit under the moving things.
  for (const m of race.markers) {
    const xy = at(m)
    if (!xy || !inside(map.bounds, xy[0], xy[1], 6)) continue
    const [x, y] = xy
    const s = 4.5 * unit
    ctx.beginPath()
    if (m.kind === 'shortcut') { ctx.moveTo(x, y - s); ctx.lineTo(x + s, y); ctx.lineTo(x, y + s); ctx.lineTo(x - s, y); ctx.closePath() } // a diamond gate
    else { ctx.moveTo(x - s, y - s); ctx.lineTo(x + s, y - s); ctx.lineTo(x + s, y + s); ctx.lineTo(x - s, y + s); ctx.closePath() } // a square breaker
    ctx.fillStyle = m.broken ? C.broken : m.kind === 'shortcut' ? C.shortcut : C.breaker
    ctx.globalAlpha = m.broken ? 0.55 : 1
    ctx.fill()
    ctx.strokeStyle = C.ribbonEdge; ctx.lineWidth = 1.5; ctx.stroke()
    if (m.broken) { ctx.beginPath(); ctx.moveTo(x - s, y - s); ctx.lineTo(x + s, y + s); ctx.moveTo(x + s, y - s); ctx.lineTo(x - s, y + s); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke() }
    ctx.globalAlpha = 1
    drawn.markers++
  }

  // The next two checkpoints: the next one big and green, the one after smaller and gold. The next is never lost off the map.
  const n = race.checkpoints.length
  const upcoming: RacePoint[] = []
  for (let i = 0; i < Math.min(2, n); i++) {
    const k = race.next + i
    if (k >= 0 && (k < n || race.loop)) upcoming.push(race.checkpoints[((k % n) + n) % n])
  }
  upcoming.forEach((cp, i) => {
    const xy = at(cp)
    if (!xy) return
    const [x, y] = xy
    const first = i === 0
    const r = (first ? 8 : 5.5) * unit
    const color = first ? C.next : C.later
    if (inside(map.bounds, x, y, r)) {
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fillStyle = color; ctx.globalAlpha = first ? 0.35 : 0.25; ctx.fill()
      ctx.globalAlpha = 1; ctx.strokeStyle = color; ctx.lineWidth = first ? 3 : 2; ctx.stroke()
      ctx.beginPath(); ctx.arc(x, y, r * 0.3, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill()
      drawn.checkpoints++
    } else if (first && map.bounds) {
      const pin = pinToRim(map.bounds, x, y, 7)
      ctx.save(); ctx.translate(pin.x, pin.y); ctx.rotate(pin.angle)
      ctx.beginPath(); ctx.moveTo(0, -8); ctx.lineTo(7, 6); ctx.lineTo(0, 2); ctx.lineTo(-7, 6); ctx.closePath()
      ctx.fillStyle = color; ctx.fill(); ctx.strokeStyle = C.ribbonEdge; ctx.lineWidth = 1.5; ctx.stroke()
      ctx.restore()
      drawn.pinned = true
      drawn.checkpoints++
    }
  })

  // Rivals: a dot each.
  for (const rv of race.rivals) {
    const xy = at(rv)
    if (!xy || !inside(map.bounds, xy[0], xy[1], 4)) continue
    const [x, y] = xy
    ctx.beginPath(); ctx.arc(x, y, 3.5 * unit, 0, Math.PI * 2)
    ctx.fillStyle = rv.color ?? C.rival; ctx.fill()
    ctx.strokeStyle = C.ribbonEdge; ctx.lineWidth = 1.5; ctx.stroke()
    drawn.rivals++
  }

  // Police: the cone of what each sees, then the flashing icon. A cone is a wedge turned to the cop's heading.
  for (const cop of race.cops) {
    const xy = at(cop), ahead = map.project(cop.x + Math.sin(cop.yaw), cop.z - Math.cos(cop.yaw))
    if (!xy || !ahead) continue
    const [x, y] = xy
    const reach = Math.max(1, cop.range * map.pxPerMetre)
    // The cone is drawn if its apex or any part is near the map; the apex test with the reach as padding is cheap and enough.
    if (map.bounds && Math.hypot(x - map.bounds.cx, y - map.bounds.cy) > map.bounds.r + reach) continue
    const flash = copFlash(race.time, cop.alert)
    const color = flash === 'red' ? C.copRed : C.copBlue
    // The minimap's up is the player's heading, so a cop's own yaw is taken against the map's: `project` is a rotation and
    // scale, so the direction of a heading is the projected step along it.
    const heading = Math.atan2(ahead[0] - x, -(ahead[1] - y)) // 0 up, clockwise, on the canvas
    ctx.save(); ctx.translate(x, y); ctx.rotate(heading)
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.arc(0, 0, reach, -Math.PI / 2 - cop.fov / 2, -Math.PI / 2 + cop.fov / 2); ctx.closePath()
    ctx.fillStyle = cop.alert ? C.copRed : color; ctx.globalAlpha = cop.alert ? 0.3 : 0.14; ctx.fill()
    ctx.globalAlpha = 0.55; ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.stroke(); ctx.globalAlpha = 1
    ctx.restore()
    drawn.cones++
    if (!inside(map.bounds, x, y, 5)) continue
    const s = 5.5 * unit
    ctx.save(); ctx.translate(x, y); ctx.rotate(heading)
    ctx.beginPath(); ctx.moveTo(0, -s * 1.25); ctx.lineTo(s, s); ctx.lineTo(-s, s); ctx.closePath() // a chevron nosed along its heading
    ctx.fillStyle = color; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke()
    ctx.restore()
    drawn.cops++
  }

  ctx.restore()
  return drawn
}
