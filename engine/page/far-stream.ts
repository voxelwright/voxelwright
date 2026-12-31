// Distances and reach are in cells (10 cm). Keep the coarse silhouette independently of detail.
/** The finest band, which only desktop High and Ultra ask for, and how far out (cells). A phone asks for bands below it. */
export const FINEST_BAND = 2, FINEST_BAND_MAX = 12_000
/** How far out a phone asks for any detail band (cells). offline.ts plans a phone's download and a race corridor by these. */
export const PHONE_DETAIL_MAX = 22_000
export function wantsFarDetail(band: number, phone: boolean, fine: boolean, visible: boolean,
  d: number, maxD2: number, reach: number, pixels: number, faceFocal: number): boolean {
  if (!visible || maxD2 < (reach * 0.92) ** 2) return false
  if (band === FINEST_BAND && (phone || !fine || d < reach || d > FINEST_BAND_MAX)) return false
  if (phone && d > PHONE_DETAIL_MAX) return false
  return d * (phone ? Math.max(1.2, pixels) : pixels) < faceFocal * 10
}

/**
 * How far out (cells) the detail in view goes when it is more than the far model may hold: the nearest tiles first.
 * `away` and `faces` are the tiles in view that ask for detail, `n` of them: how far off, and how many faces their detail is.
 * Infinity when all of it fits in `room`. Taken as it came, a skyline's small far tiles filled the budget before the big near
 * one was asked for, and the tallest tower in the city was left to 1.6 m cells, or was not, by the order the files came in.
 */
export function detailWithin(away: Float64Array, faces: Float64Array, n: number, room: number): number {
  let sum = 0
  for (let i = 0; i < n; i++) sum += faces[i]
  if (sum <= room) return Infinity
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => away[a] - away[b])
  sum = 0
  for (const i of order) {
    sum += faces[i]
    if (sum > room) return away[i]
  }
  return Infinity
}

/** While driving, a detail band starts at most one new object per this many ms (#1620). */
export const DRIVE_DETAIL_GAP = 90_000
/** A heading more than ~120° from the one its current object was chosen for is a reversal (cosine). */
export const DRIVE_REVERSE_COS = -0.5
/** Reversals open the pace early at most once per this many ms, so repeated turning cannot unlock every pack (#1663). */
export const DRIVE_REVERSE_GAP = 20_000
/** A heading counts as settled once it has stayed within ~10° (cosine) for this many ms. */
export const DRIVE_STEADY_COS = Math.cos(10 * Math.PI / 180), DRIVE_STEADY_MS = 300

// A fast-moving camera can cross a detail tile before the download completes. Pace new objects,
// never the other members of the selected pack. Resume normal filling on slowing down.
// The object a band holds was chosen ahead of the heading it started on (drivePackDistance). After a reversal it is
// behind the camera, and the view the player now drives into has only the coarse band: `turned` lets that band start
// one new object at once instead of waiting out DRIVE_DETAIL_GAP (#1663). Each grant is spent by one `start`, and
// grants are DRIVE_REVERSE_GAP apart, so the pace still bounds bytes on a drive that keeps turning.
export class DriveDetail {
  private next = [0, 0, 0]
  private current = ['', '', '']
  private hx = [0, 0, 0]
  private hz = [0, 0, 0]
  private granted = [-Infinity, -Infinity, -Infinity]
  allowed(band: number, key: string, now: number, driving: boolean): boolean {
    return !driving || now >= this.next[band] || key === this.current[band]
  }
  start(band: number, key: string, now: number, fx = 0, fz = 0): void {
    if (key === this.current[band]) return
    this.current[band] = key
    this.next[band] = now + DRIVE_DETAIL_GAP
    this.hx[band] = fx
    this.hz[band] = fz
  }
  private sx = 0
  private sz = 0
  private steadySince = 0
  /**
   * Called once a frame with the view's horizontal forward; returns whether any band's pace was opened. It waits for the
   * heading to hold within DRIVE_STEADY_COS for DRIVE_STEADY_MS, so a pack is never aimed along a heading mid-turn.
   */
  turned(fx: number, fz: number, now: number): boolean {
    const len = Math.hypot(fx, fz)
    if (!(len > 1e-6)) return false
    const sl = Math.hypot(this.sx, this.sz)
    if (!(sl > 1e-6) || (fx * this.sx + fz * this.sz) / (len * sl) < DRIVE_STEADY_COS) {
      this.sx = fx
      this.sz = fz
      this.steadySince = now
    }
    if (now - this.steadySince < DRIVE_STEADY_MS) return false
    let opened = false
    for (let band = 0; band < this.next.length; band++) {
      if (now >= this.next[band] || now - this.granted[band] < DRIVE_REVERSE_GAP) continue
      const hl = Math.hypot(this.hx[band], this.hz[band])
      if (!(hl > 1e-6) || (fx * this.hx[band] + fz * this.hz[band]) / (len * hl) > DRIVE_REVERSE_COS) continue
      this.next[band] = now
      this.granted[band] = now
      opened = true
    }
    return opened
  }
}

// Aim a pack width beyond the handover while moving. A pack centred on the eye
// spends much of its useful lifetime behind the camera or inside voxel coverage.
export function drivePackDistance(x: number, z: number, side: number, size: number,
  ex: number, ez: number, fx: number, fz: number, reach: number): number {
  const width = side * size
  const dx = (Math.floor(x / side) + 0.5) * width - ex - fx * (reach + width)
  const dz = (Math.floor(z / side) + 0.5) * width - ez - fz * (reach + width)
  return dx * dx + dz * dz
}
