import { snapToRoad } from './gps.ts'
import type { MapData } from './nav-data.ts'

// World-space metres, x east, z south. Reuse segment storage between predictions.
// Each segment is x,z,dx,dz,1/length²,priority. Keep the path through bends, not just its tip.
export interface StreamHint {
  readonly segments: Float64Array
  readonly end: number
  readonly race: boolean
  readonly braking: boolean
  readonly signature: number
}
export interface StreamInput {
  x: number; z: number; vx: number; vz: number
  lookX: number; lookZ: number; yawRate: number
  steer: number; brake: number; handbrake: boolean
  roadblocks?: readonly number[]
  /** The routed race line in 10 cm cells, as used by the race's reset and rivals. */
  line?: Float64Array | null
}

export function corridorWeight(hint: StreamHint, x: number, z: number, radius: number, end = hint.end): number {
  let weight = 0
  const a = hint.segments
  for (let i = 0; i < end; i += 6) {
    if (a[i + 5] <= weight) continue
    const u = x - a[i], v = z - a[i + 1], dx = a[i + 2], dz = a[i + 3]
    const t = Math.max(0, Math.min(1, (u * dx + v * dz) * a[i + 4]))
    if ((u - dx * t) ** 2 + (v - dz * t) ** 2 <= radius * radius) {
      weight = a[i + 5]
      if (weight === 1) break
    }
  }
  return weight
}

export class RoadGraphStreamPredictor implements StreamHint {
  readonly segments = new Float64Array(6 * 256)
  end = 0
  race = false
  braking = false
  signature = 0
  private cursor = 0
  private line?: Float64Array | null
  private add(x: number, z: number, dx: number, dz: number, weight: number, budget: number) {
    const d = Math.sqrt(dx * dx + dz * dz)
    if (!d || budget <= 0 || this.end === this.segments.length) return 0
    const scale = Math.min(1, budget / d), a = this.segments
    a[this.end++] = x; a[this.end++] = z
    a[this.end++] = dx * scale; a[this.end++] = dz * scale
    a[this.end++] = 1 / (d * scale) ** 2; a[this.end++] = weight
    // Changes to fork priority or to an endpoint's L0 sector matter. Motion
    // within a sector does not warrant a complete replan of all clip boxes.
    this.signature = Math.imul(this.signature ^ Math.floor((x + dx * scale) / 6.4), 31)
    this.signature = Math.imul(this.signature ^ Math.floor((z + dz * scale) / 6.4), 31) + Math.round(weight * 100) | 0
    return d
  }

  // Track the nearest leg locally. Resets and shortcuts can jump out of the window.
  private spline(line: Float64Array, x: number, z: number) {
    let nearest = Infinity, start = 0, px = x, pz = z
    const scan = (from: number, to: number) => {
      for (let i = from; i < to; i += 2) {
        const ax = line[i] / 10, az = line[i + 1] / 10
        const dx = line[i + 2] / 10 - ax, dz = line[i + 3] / 10 - az
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)))
        const u = ax + t * dx, v = az + t * dz, d = (x - u) ** 2 + (z - v) ** 2
        if (d < nearest) { nearest = d; start = i; px = u; pz = v }
      }
    }
    scan(Math.max(0, this.cursor - 12), Math.min(line.length - 2, this.cursor + 96))
    if (nearest > 30 ** 2) scan(0, line.length - 2)
    this.cursor = start
    let left = 600
    const last = line.length - 2
    const loop = line.length >= 6 && line[last] === line[0] && line[last + 1] === line[1]
    for (let j = start + 2; j <= (loop ? start + last : last) && left > 0; j += 2) {
      const i = j > last ? j - last : j
      const u = line[i] / 10, v = line[i + 1] / 10
      left -= this.add(px, pz, u - px, v - pz, 1, left)
      px = u; pz = v
    }
  }

  predict(map: MapData | null, input: StreamInput): StreamHint {
    const { x, z, vx, vz, line, lookX, lookZ, roadblocks } = input
    const speed = Math.sqrt(vx * vx + vz * vz)
    let hx = speed > 2 ? vx / speed : lookX, hz = speed > 2 ? vz / speed : lookZ
    this.end = 0
    this.braking = input.brake >= 0.65 || input.handbrake
    this.race = !!line
    this.signature = +this.braking + 2 * +this.race
    if (line !== this.line) { this.line = line; this.cursor = 0 }
    if (line) this.spline(line, x, z)
    const routeEnd = this.end
    let blocked = false
    if (roadblocks) for (let i = 0; i < roadblocks.length; i += 2) {
      const dx = roadblocks[i] - x, dz = roadblocks[i + 1] - z, along = dx * hx + dz * hz
      if (along > 0 && along <= 150 && Math.abs(dx * hz - dz * hx) < 16) blocked = true
    }
    const turn = input.steer * (input.handbrake ? 2 : 1) + input.yawRate * 0.45 + hx * lookZ - hz * lookX
    const snap = map && snapToRoad(map, x, z, 35)
    let left = Math.max(250, Math.min(400, speed * 6))
    if (!map || !snap) {
      if (!routeEnd) this.add(x, z, hx * left, hz * left, 1, left)
      return this
    }
    const { nodes: p, adjOff: off, adjTo: to } = map
    let prev = map.edgeA[snap.edge], node = map.edgeB[snap.edge]
    if ((p[node * 2] - p[prev * 2]) * hx + (p[node * 2 + 1] - p[prev * 2 + 1]) * hz < 0) [prev, node] = [node, prev]
    let ax = snap.x, az = snap.z, travelled = 0
    for (let step = 0; step < 64 && left > 0; step++) {
      const u = p[node * 2], v = p[node * 2 + 1], dx = u - ax, dz = v - az
      const d = this.add(ax, az, dx, dz, 1, left)
      left -= d; travelled += d
      if (left <= 0) break
      if (d) { hx = dx / d; hz = dz / d }
      let next = -1, best = -Infinity
      for (let j = off[node]; j < off[node + 1]; j++) {
        const n = to[j]
        if (n === prev) continue
        const bx = p[n * 2] - u, bz = p[n * 2 + 1] - v
        const alignment = (bx * hx + bz * hz) / (Math.sqrt(bx * bx + bz * bz) || 1)
        const follows = routeEnd && corridorWeight(this, u + bx * 0.5, v + bz * 0.5, 8, routeEnd)
        const score = alignment + (follows ? 2 : 0)
        if (score > best) { best = score; next = n }
      }
      if (next < 0) break
      const pause = this.braking && travelled <= 80 && off[node + 1] - off[node] > 2
      if (travelled <= 150) for (let j = off[node]; j < off[node + 1]; j++) {
        const fork = to[j]
        if (fork === prev || fork === next) continue
        const bx = p[fork * 2] - u, bz = p[fork * 2 + 1] - v
        const early = travelled <= Math.max(20, speed * 1.5) && turn * Math.sign(hx * bz - hz * bx) > 0.25
        const boost = pause || early || blocked
        const start = this.end
        const length = this.add(u, v, bx, bz, boost ? 0.75 : 0.6, boost ? 150 : 120)
        // Keep both exits at the second junction. Only a downstream rejoin promotes the approach.
        for (let k = off[fork]; k < off[fork + 1] && length < 150; k++) {
          const n = to[k]
          if (n === node) continue
          const ex = p[n * 2], ez = p[n * 2 + 1]
          const shortcut = routeEnd && (ex - u) * hx + (ez - v) * hz > 12 && corridorWeight(this, ex, ez, 8, routeEnd)
          if (shortcut) this.segments[start + 5] = 0.75
          const high = boost || shortcut
          this.add(u + bx, v + bz, ex - u - bx, ez - v - bz, high ? 0.75 : 0.6, (high ? 150 : 120) - length)
        }
      }
      if (pause) {
        // The scripted route is still useful for identifying escape alleys,
        // but the straight beyond this junction must give those exits priority.
        if (routeEnd) {
          this.segments.copyWithin(0, routeEnd, this.end)
          this.end -= routeEnd
        }
        break
      }
      ax = u; az = v; prev = node; node = next
    }
    return this
  }
}

// Registered by the chase as barriers are placed and removed, in map metres.
export const roadblocks: number[] = []
