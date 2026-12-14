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

// A fast-moving camera can cross a detail tile before the download completes. Pace new objects,
// never the other members of the selected pack. Resume normal filling on slowing down.
export class DriveDetail {
  private next = [0, 0, 0]
  private current = ['', '', '']
  allowed(band: number, key: string, now: number, driving: boolean): boolean {
    return !driving || now >= this.next[band] || key === this.current[band]
  }
  start(band: number, key: string, now: number): void {
    if (key === this.current[band]) return
    this.current[band] = key
    this.next[band] = now + 90_000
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
