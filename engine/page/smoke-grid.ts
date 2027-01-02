// Coarse 32 x 32 x 32 local Eulerian smoke advection grid (#166, #1568): tracks smoke density,
// temperature and 3D velocities at 0.8 m (8 world-cell) resolution around active fires and the
// camera. Includes both the CPU `SmokeGrid` (for headless Node tests & Mobile/Low fallback) and
// `createGpuSmokeGrid` (full GPU compute 32^3 buoyant fire/smoke/steam solver + vorticity
// confinement + L0 voxel solid obstacles + volumetric raymarcher at 60+ fps, 0 ms when idle).
import { pagedLeafWgsl } from './paged-bricks-wgsl.ts'
import { NEAR, shader } from '../probe/gpu.ts'
import type { View } from './march.ts'
import type { VoxelCollisionWorld } from './gpu-particles.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'

/** Cells along each axis of the local smoke volume. */
export const SMOKE_GRID_SIZE = 32
/** Finest world cells (10 cm each) spanned by one smoke cell (8 cells = 0.8 m; 32 cells = 25.6 m). */
export const SMOKE_CELL_SIZE = 8
/** Maximum simultaneous thermal updraft buoyancy columns tracked by `SmokeGrid`. */
export const MAX_THERMAL_UPDRAFTS = 24

const N = SMOKE_GRID_SIZE
const NN = N * N
const TOTAL = N * N * N
const HALF_SPAN = (N >> 1) * SMOKE_CELL_SIZE

/** Thermal buoyancy acceleration in grid cells/s^2 per unit temperature. */
const BUOYANCY = 8.0
/** Max velocity component in grid cells/s (clamped so backtraces stay local). */
const MAX_VEL = 14.0
/** Pressure projection Gauss-Seidel SOR iterations (warm-started across steps) and relaxation factor. */
const PRESSURE_ITERS = 3
const SOR_OMEGA = 1.5
/** Exponential decay rates (1/s) for smoke density, temperature, steam ratio and momentum. */
const DENSITY_DECAY = 0.06
const TEMP_DECAY = 0.32
const STEAM_DECAY = 0.22
const VEL_DAMP = 0.35
/** Minimum visible density returned by `samplePuffs`. */
const MIN_VISIBLE_DENSITY = 0.02

export type UpdraftKind = 'fire' | 'steam' | 'vent'

export interface ThermalUpdraftInput {
  /** Optional stable id to refresh an existing thermal column in place. */
  id?: number
  /** Base world coordinates in finest cells (1 cell = 10 cm). */
  x: number
  y: number
  z: number
  /** Column radius in world cells (default `24` = 2.4 m). */
  radius: number
  /** Vertical reach of the buoyancy column in world cells (default `96` = 9.6 m). */
  height: number
  /** Upward buoyancy acceleration in world cells/s^2 (default `120`). */
  strength: number
  /** Heat injected near the column base (default `3.2` for fire, `1.2` for steam, `1.8` for vent). */
  temperature?: number
  /** Plume archetype controlling thermal lift, swirl, and steam fraction. */
  kind?: UpdraftKind
  /** Lifetime in seconds before the column dissipates (default `6.0` fire, `2.8` steam, `8.0` vent). */
  ttl?: number
  /** Helical vorticity swirl velocity in world cells/s (default `24`). */
  swirl?: number
  /** Smoke/steam density injected per second near the base (default `1.2` fire, `3.0` steam, `0.6` vent). */
  densityRate?: number
}

export interface ThermalUpdraftState {
  readonly id: number
  readonly kind: UpdraftKind
  readonly x: number
  readonly y: number
  readonly z: number
  readonly radius: number
  readonly height: number
  readonly strength: number
  readonly temperature: number
  readonly swirl: number
  readonly densityRate: number
  readonly age: number
  readonly ttl: number
  readonly weight: number
}

export interface UpdraftSample {
  /** Combined upward + swirling velocity in finest world cells/s. */
  vx: number
  vy: number
  vz: number
  /** Local thermal temperature. */
  temp: number
  /** Local steam fraction in `[0, 1]` (high for extinguishing steam bursts). */
  steam: number
  /** Peak tangential swirl speed in world cells/s. */
  swirl: number
  /** Dominant thermal column archetype affecting this point, or null. */
  kind: UpdraftKind | null
}

export type SolidSampler = (wx: number, wy: number, wz: number) => boolean

/**
 * Bulk 3D solidity sampler filling `out[ix + nx * (iz + nz * iy)]` with `0` (air) or `1` (solid)
 * at `(ox + ix * step, oy + iy * step, oz + iz * step)` in one batched Wasm call.
 */
export type SolidBoxSampler = (
  ox: number,
  oy: number,
  oz: number,
  step: number,
  nx: number,
  ny: number,
  nz: number,
  out: Uint8Array,
) => void

export interface SmokePuffSample {
  x: number
  y: number
  z: number
  density: number
  temp: number
  vx: number
  vy: number
  vz: number
  size: number
  /** Steam fraction in `[0, 1]` (non-zero for extinguishing steam bursts). */
  steam?: number
}

export interface SmokeBounds {
  minX: number
  minY: number
  minZ: number
  maxX: number
  maxY: number
  maxZ: number
}

export class SmokeGrid {
  readonly size = N
  readonly cellSize = SMOKE_CELL_SIZE

  density: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  temp: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  /** Per-cell steam fraction in `[0, 1]` (distinguishes white extinguishing steam plumes from dark fire smoke). */
  steam: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  // Staggered MAC face velocities (grid cells/s):
  // vx[i] lies on the -x face of cell i (between x-1 and x),
  // vy[i] lies on the -y face of cell i (between y-1 and y),
  // vz[i] lies on the -z face of cell i (between z-1 and z).
  vx: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  vy: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  vz: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  solid: Uint8Array<ArrayBuffer> = new Uint8Array(TOTAL)

  private densityNext: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  private tempNext: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  private steamNext: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  private vxNext: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  private vyNext: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  private vzNext: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  private solidNext: Uint8Array<ArrayBuffer> = new Uint8Array(TOTAL)
  private solidScratch: Uint8Array<ArrayBuffer> = new Uint8Array(TOTAL)
  private div: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  private pressure: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  private invOpen: Float32Array<ArrayBuffer> = new Float32Array(TOTAL)
  private sampleIdx: Int32Array<ArrayBuffer> = new Int32Array(TOTAL)
  private hasSteam = false
  private nextUpdraftId = 1
  private updrafts: {
    active: boolean
    id: number
    kind: UpdraftKind
    x: number; y: number; z: number
    radius: number; height: number
    strength: number; temperature: number
    swirl: number; densityRate: number
    age: number; ttl: number
  }[] = Array.from({ length: MAX_THERMAL_UPDRAFTS }, () => ({
    active: false, id: 0, kind: 'fire' as UpdraftKind,
    x: 0, y: 0, z: 0, radius: 24, height: 96,
    strength: 120, temperature: 3.2, swirl: 24, densityRate: 1.2,
    age: 0, ttl: 6,
  }))
  private _updraftCount = 0

  // Two root words, then two words per brick. Both levels use X, Z, Y bit order.
  // Each leaf covers 2x2x2 smoke cells.
  private occupancy = new Uint32Array(130)
  private maskDirty = false

  private markOccupied(x: number, y: number, z: number): void {
    const brick = (x >> 3) + ((z >> 3) << 2) + ((y >> 3) << 4)
    const leaf = ((x >> 1) & 3) + (((z >> 1) & 3) << 2) + (((y >> 1) & 3) << 4)
    this.occupancy[brick >> 5] |= 1 << (brick & 31)
    this.occupancy[2 + brick * 2 + (leaf >> 5)] |= 1 << (leaf & 31)
  }

  private syncOccupancy(): void {
    if (!this.maskDirty) return
    this.occupancy.fill(0)
    for (let i = 0; i < TOTAL; i++) {
      if (this.density[i] >= MIN_VISIBLE_DENSITY && !this.solid[i]) {
        this.markOccupied(i & 31, i >> 10, (i >> 5) & 31)
      }
    }
    this.maskDirty = false
  }

  /** Snapshot in GPU upload order, root first and then 64 leaf masks. */
  exportBitmask(): Uint32Array<ArrayBuffer> {
    this.syncOccupancy()
    return this.occupancy.slice()
  }

  /** Conservative plume interval in ray parameter units (world cells for a unit direction). */
  rayInterval(origin: readonly number[], dir: readonly number[], tMax: number) {
    this.syncOccupancy()
    const result = { hit: false, tEnter: 0, tExit: 0, visitedBricks: 0 }
    if (!(this.occupancy[0] | this.occupancy[1]) || !(tMax > 0)) return result
    const local = [origin[0] - this.originX, origin[1] - this.originY, origin[2] - this.originZ]
    let start = 0, end = tMax
    const bounds = [this.actMinX, this.actMinY, this.actMinZ]
    const upper = [this.actMaxX, this.actMaxY, this.actMaxZ]
    for (let a = 0; a < 3; a++) {
      const lo = bounds[a] * SMOKE_CELL_SIZE
      const hi = (upper[a] + 1) * SMOKE_CELL_SIZE
      if (dir[a] === 0) {
        if (local[a] < lo || local[a] >= hi) return result
      } else {
        const u = (lo - local[a]) / dir[a], v = (hi - local[a]) / dir[a]
        start = Math.max(start, Math.min(u, v))
        end = Math.min(end, Math.max(u, v))
      }
    }
    if (!(start < end) || !dir.some(v => v !== 0)) return result

    // Traverse one aligned lattice at a time. Advancing integer coordinates on ties
    // also handles axis-aligned rays and starts exactly on a negative-going face.
    const walk = (size: number, t: number, limit: number, parent: number) => {
      const cellAt = (a: number) => {
        const pos = (local[a] + dir[a] * t) / size
        const cell = dir[a] < 0 ? Math.ceil(pos) - 1 : Math.floor(pos)
        return Math.max(0, Math.min(N * SMOKE_CELL_SIZE / size - 1, cell))
      }
      const faceTime = (c: number, a: number) => dir[a] === 0 ? Infinity :
        ((c + Number(dir[a] > 0)) * size - local[a]) / dir[a]
      let x = cellAt(0), y = cellAt(1), z = cellAt(2)
      let tx = faceTime(x, 0), ty = faceTime(y, 1), tz = faceTime(z, 2)
      while (t < limit) {
        const stop = Math.min(limit, tx, ty, tz)
        const bit = (x & 3) + ((z & 3) << 2) + ((y & 3) << 4)
        const word = parent < 0 ? 0 : 2 + parent * 2
        if (parent < 0) result.visitedBricks++
        if (stop > t && (this.occupancy[word + (bit >> 5)] & (1 << (bit & 31)))) {
          if (parent < 0) walk(size / 4, t, stop, bit)
          else {
            if (!result.hit) result.tEnter = t
            result.hit = true
            result.tExit = stop
          }
        }
        if (stop === limit) break
        if (tx === stop) { x += Math.sign(dir[0]); tx = faceTime(x, 0) }
        if (ty === stop) { y += Math.sign(dir[1]); ty = faceTime(y, 1) }
        if (tz === stop) { z += Math.sign(dir[2]); tz = faceTime(z, 2) }
        t = Math.max(t, stop)
      }
    }
    walk(8 * SMOKE_CELL_SIZE, start, end, -1)
    return result
  }

  originX = 0
  originY = 0
  originZ = 0
  private initialized = false
  private active = false
  private _activeCount = 0
  // Tight active grid-cell bounds (inclusive) so empty parts of the 25.6 m^3 volume cost 0 ms.
  private actMinX = N
  private actMaxX = -1
  private actMinY = N
  private actMaxY = -1
  private actMinZ = N
  private actMaxZ = -1

  get isInitialized(): boolean { return this.initialized }
  get activeCount(): number { return this._activeCount }
  get updraftCount(): number { return this._updraftCount }

  /** Resets all smoke, temperature, steam, updrafts, velocity and pressure (keeps obstacle map). */
  clear(): void {
    this.maskDirty = false
    this.occupancy.fill(0)
    this.density.fill(0)
    this.temp.fill(0)
    if (this.hasSteam) {
      this.steam.fill(0)
      this.hasSteam = false
    }
    this.clearUpdrafts()
    this.vx.fill(0)
    this.vy.fill(0)
    this.vz.fill(0)
    this.pressure.fill(0)
    this.active = false
    this._activeCount = 0
    this.actMinX = N; this.actMaxX = -1
    this.actMinY = N; this.actMaxY = -1
    this.actMinZ = N; this.actMaxZ = -1
  }

  /** Registers or refreshes a thermal updraft buoyancy column (fire plume, extinguishing steam burst, or vent). */
  addUpdraft(input: ThermalUpdraftInput): number {
    const kind: UpdraftKind = input.kind ?? 'fire'
    let slot = -1
    if (input.id !== undefined) {
      for (let i = 0; i < MAX_THERMAL_UPDRAFTS; i++) {
        if (this.updrafts[i].active && this.updrafts[i].id === input.id) {
          slot = i
          break
        }
      }
    }
    if (slot < 0) {
      let oldestSlot = 0
      let oldestFrac = -1
      for (let i = 0; i < MAX_THERMAL_UPDRAFTS; i++) {
        const u = this.updrafts[i]
        if (!u.active) {
          slot = i
          break
        }
        const frac = u.age / Math.max(u.ttl, 1e-3)
        if (frac > oldestFrac) {
          oldestFrac = frac
          oldestSlot = i
        }
      }
      if (slot < 0) slot = oldestSlot
      else this._updraftCount++
    }
    const u = this.updrafts[slot]
    const id = input.id ?? this.nextUpdraftId++
    u.active = true
    u.id = id
    u.kind = kind
    u.x = input.x
    u.y = input.y
    u.z = input.z
    u.radius = Math.max(SMOKE_CELL_SIZE, input.radius)
    u.height = Math.max(SMOKE_CELL_SIZE * 2, input.height)
    u.strength = Math.max(0, input.strength)
    u.temperature = input.temperature ?? (kind === 'fire' ? 3.2 : kind === 'steam' ? 1.2 : 1.8)
    u.swirl = input.swirl ?? (kind === 'steam' ? 30 : 24)
    u.densityRate = Math.max(0, input.densityRate ?? (kind === 'steam' ? 3.0 : kind === 'fire' ? 1.2 : 0.6))
    u.age = 0
    u.ttl = Math.max(0.1, input.ttl ?? (kind === 'steam' ? 2.8 : kind === 'fire' ? 6.0 : 8.0))
    this.active = true
    return id
  }

  /** Removes one thermal updraft column by id. */
  removeUpdraft(id: number): boolean {
    for (let i = 0; i < MAX_THERMAL_UPDRAFTS; i++) {
      if (this.updrafts[i].active && this.updrafts[i].id === id) {
        this.updrafts[i].active = false
        this._updraftCount = Math.max(0, this._updraftCount - 1)
        return true
      }
    }
    return false
  }

  /** Clears all active thermal updraft columns. */
  clearUpdrafts(): void {
    for (let i = 0; i < MAX_THERMAL_UPDRAFTS; i++) this.updrafts[i].active = false
    this._updraftCount = 0
  }

  /** Returns snapshots of currently active thermal updraft columns. */
  getUpdrafts(): ThermalUpdraftState[] {
    const out: ThermalUpdraftState[] = []
    for (let i = 0; i < MAX_THERMAL_UPDRAFTS; i++) {
      const u = this.updrafts[i]
      if (!u.active) continue
      const f = Math.max(0, Math.min(1, u.age / u.ttl))
      out.push({
        id: u.id,
        kind: u.kind,
        x: u.x, y: u.y, z: u.z,
        radius: u.radius, height: u.height,
        strength: u.strength, temperature: u.temperature,
        swirl: u.swirl, densityRate: u.densityRate,
        age: u.age, ttl: u.ttl,
        weight: 1 - f * f,
      })
    }
    return out
  }

  /**
   * Triggers an extinguishing steam burst at `(wx, wy, wz)` (finest world cells):
   * cools nearby fire cells, injects dense white steam with upward lift, and spawns
   * a buoyant `'steam'` thermal updraft column.
   */
  triggerSteamBurst(wx: number, wy: number, wz: number, intensity = 1.0, radius = 24): number {
    const scale = Math.max(0.1, Math.min(3.0, intensity))
    const r = Math.max(SMOKE_CELL_SIZE, radius)
    const rGrid = Math.ceil(r / SMOKE_CELL_SIZE)
    const cx = Math.floor((wx - this.originX) / SMOKE_CELL_SIZE)
    const cy = Math.floor((wy - this.originY) / SMOKE_CELL_SIZE)
    const cz = Math.floor((wz - this.originZ) / SMOKE_CELL_SIZE)
    const x0 = Math.max(1, cx - rGrid), x1 = Math.min(N - 2, cx + rGrid)
    const y0 = Math.max(1, cy - 1), y1 = Math.min(N - 2, cy + rGrid + 1)
    const z0 = Math.max(1, cz - rGrid), z1 = Math.min(N - 2, cz + rGrid)
    const rSq = r * r
    const solid = this.solid
    for (let y = y0; y <= y1; y++) {
      const cellY = this.originY + (y + 0.5) * SMOKE_CELL_SIZE
      const dy = cellY - wy
      const yOff = y << 10
      for (let z = z0; z <= z1; z++) {
        const cellZ = this.originZ + (z + 0.5) * SMOKE_CELL_SIZE
        const dz = cellZ - wz
        const row = yOff + (z << 5)
        for (let x = x0; x <= x1; x++) {
          const idx = row + x
          if (solid[idx]) continue
          const cellX = this.originX + (x + 0.5) * SMOKE_CELL_SIZE
          const dx = cellX - wx
          const dSq = dx * dx + dy * dy + dz * dz
          if (dSq > rSq) continue
          const falloff = 1 - Math.sqrt(dSq) / r
          const w = falloff * falloff
          // Quench hot fire temperature into dense, warm-buoyant extinguishing steam.
          const oldT = this.temp[idx]
          const steamGain = (1.65 * scale + oldT * 0.45) * w
          const nextD = Math.min(4.0, this.density[idx] + steamGain)
          if (nextD > 0.005 && this.density[idx] <= 0.005) this._activeCount++
          this.density[idx] = nextD
          this.temp[idx] = Math.min(2.2, oldT * 0.25 + 1.15 * scale * w)
          this.steam[idx] = Math.min(1.0, Math.max(this.steam[idx], 0.92 * falloff + 0.08))
          this.hasSteam = true
          if (nextD >= MIN_VISIBLE_DENSITY) this.markOccupied(x, y, z)
          if (x < this.actMinX) this.actMinX = x; if (x > this.actMaxX) this.actMaxX = x
          if (y < this.actMinY) this.actMinY = y; if (y > this.actMaxY) this.actMaxY = y
          if (z < this.actMinZ) this.actMinZ = z; if (z > this.actMaxZ) this.actMaxZ = z
          const upKick = (5.5 * scale) * w
          if (!solid[idx - NN]) this.vy[idx] = Math.min(MAX_VEL, this.vy[idx] + upKick * 0.5)
          if (y < N - 1 && !solid[idx + NN]) this.vy[idx + NN] = Math.min(MAX_VEL, this.vy[idx + NN] + upKick)
          this.active = true
        }
      }
    }
    return this.addUpdraft({
      kind: 'steam',
      x: wx, y: wy, z: wz,
      radius: r,
      height: Math.max(72, r * 3.5),
      strength: 155 * scale,
      temperature: 1.35 * scale,
      swirl: 32 * scale,
      densityRate: 2.6 * scale,
      ttl: 2.4 + 0.6 * scale,
    })
  }

  /**
   * Queries combined buoyant updraft velocity (world cells/s), temperature, and steam fraction
   * at a world-cell coordinate `(wx, wy, wz)` for lifting embers, sparks, and rising plumes.
   */
  updraftAt(wx: number, wy: number, wz: number): UpdraftSample {
    let vx = 0, vy = 0, vz = 0
    let temp = 0, steam = 0, swirl = 0
    let kind: UpdraftKind | null = null
    let bestWeight = 0

    // Sample Eulerian MAC velocity & scalar fields if inside the 32^3 grid.
    const idx = this.cellIndex(wx, wy, wz)
    if (idx >= 0 && !this.solid[idx]) {
      const x = idx & 31, z = (idx >> 5) & 31, y = idx >> 10
      const uc = x < N - 1 ? 0.5 * (this.vx[idx] + this.vx[idx + 1]) : this.vx[idx]
      const vc = y < N - 1 ? 0.5 * (this.vy[idx] + this.vy[idx + NN]) : this.vy[idx]
      const wc = z < N - 1 ? 0.5 * (this.vz[idx] + this.vz[idx + N]) : this.vz[idx]
      vx += uc * SMOKE_CELL_SIZE
      vy += vc * SMOKE_CELL_SIZE
      vz += wc * SMOKE_CELL_SIZE
      temp = this.temp[idx]
      steam = this.hasSteam ? this.steam[idx] : 0
    }

    // Add analytical thermal column lift + helical vortex swirl (works seamlessly across & beyond grid edges).
    if (this._updraftCount > 0) {
      for (let i = 0; i < MAX_THERMAL_UPDRAFTS; i++) {
        const u = this.updrafts[i]
        if (!u.active) continue
        const dy = wy - u.y
        if (dy < -SMOKE_CELL_SIZE || dy > u.height) continue
        const dx = wx - u.x
        const dz = wz - u.z
        const rHoriz = Math.hypot(dx, dz)
        // Column widens gently with altitude (plume entrainment cone).
        const hFrac = Math.max(0, Math.min(1, dy / u.height))
        const localR = u.radius * (1 + 0.55 * hFrac)
        if (rHoriz >= localR) continue
        const rNorm = rHoriz / localR
        const radW = (1 - rNorm * rNorm) * (1 - rNorm * rNorm)
        const vertW = (1 - hFrac) * (0.3 + 0.7 * Math.min(1, hFrac * 4.0))
        const lifeFrac = Math.max(0, Math.min(1, u.age / u.ttl))
        const lifeW = 1 - lifeFrac * lifeFrac
        const w = radW * vertW * lifeW
        if (w <= 1e-4) continue

        // Convert buoyancy strength into characteristic terminal column lift velocity (cells/s).
        vy += u.strength * 0.55 * w
        if (rHoriz > 1e-3) {
          const invR = 1 / rHoriz
          const rx = dx * invR, rz = dz * invR
          // Helical tangential swirl + weak inward base entrainment / upper divergence.
          const swirlVel = u.swirl * w * (0.35 + 0.65 * rNorm)
          const radialPull = (0.35 - 0.65 * hFrac) * u.swirl * 0.35 * w
          vx += (-rz * swirlVel) - rx * radialPull
          vz += (rx * swirlVel) - rz * radialPull
          if (swirlVel > swirl) swirl = swirlVel
        }
        temp = Math.max(temp, u.temperature * w)
        if (u.kind === 'steam') steam = Math.max(steam, Math.min(1, w * 1.4))
        if (w > bestWeight) {
          bestWeight = w
          kind = u.kind
        }
      }
    }

    return { vx, vy, vz, temp, steam, swirl, kind }
  }

  /** Converts a finest world-cell coordinate to a flat grid index, or -1 if outside. */
  cellIndex(wx: number, wy: number, wz: number): number {
    const ix = Math.floor((wx - this.originX) / SMOKE_CELL_SIZE)
    const iy = Math.floor((wy - this.originY) / SMOKE_CELL_SIZE)
    const iz = Math.floor((wz - this.originZ) / SMOKE_CELL_SIZE)
    if (ix < 0 || ix >= N || iy < 0 || iy >= N || iz < 0 || iz >= N) return -1
    return ix + (iz << 5) + (iy << 10)
  }

  /** Reads smoke density at a finest world-cell coordinate (0 if outside or solid). */
  sampleAt(wx: number, wy: number, wz: number): number {
    const idx = this.cellIndex(wx, wy, wz)
    if (idx < 0 || this.solid[idx]) return 0
    return this.density[idx]
  }

  /** Directly toggles one grid cell's obstacle bit at finest world-cell coordinates. */
  setSolid(wx: number, wy: number, wz: number, isSolid: boolean): void {
    const idx = this.cellIndex(wx, wy, wz)
    if (idx < 0) return
    const v = isSolid ? 1 : 0
    if (this.solid[idx] === v) return
    this.maskDirty = true
    this.solid[idx] = v
    if (v) {
      this.density[idx] = 0
      this.temp[idx] = 0
      if (this.hasSteam) this.steam[idx] = 0
      this.pressure[idx] = 0
      this.zeroSolidFaces()
    }
    this.rebuildInvOpen()
  }

  private fillSolidSlab(
    boxSampler: SolidBoxSampler,
    dst: Uint8Array,
    ox: number,
    oy: number,
    oz: number,
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    z0: number,
    z1: number,
    clearOccupied: boolean,
  ): void {
    const nx = x1 - x0 + 1
    const ny = y1 - y0 + 1
    const nz = z1 - z0 + 1
    if (nx <= 0 || ny <= 0 || nz <= 0) return
    const total = nx * ny * nz
    const scratch = this.solidScratch.subarray(0, total)
    const wx0 = Math.floor(ox + (x0 + 0.5) * SMOKE_CELL_SIZE)
    const wy0 = Math.floor(oy + (y0 + 0.5) * SMOKE_CELL_SIZE)
    const wz0 = Math.floor(oz + (z0 + 0.5) * SMOKE_CELL_SIZE)
    boxSampler(wx0, wy0, wz0, SMOKE_CELL_SIZE, nx, ny, nz, scratch)
    const plane = nx * nz
    if (clearOccupied) {
      for (let iy = 0; iy < ny; iy++) {
        const dstY = (y0 + iy) << 10
        const srcY = iy * plane
        for (let iz = 0; iz < nz; iz++) {
          const dstRow = dstY + ((z0 + iz) << 5) + x0
          const srcRow = srcY + iz * nx
          for (let ix = 0; ix < nx; ix++) {
            const s = scratch[srcRow + ix] ? 1 : 0
            const idx = dstRow + ix
            dst[idx] = s
            if (s) {
              this.density[idx] = 0
              this.temp[idx] = 0
              this.pressure[idx] = 0
            }
          }
        }
      }
    } else if (nx === N && nz === N) {
      dst.set(scratch, y0 << 10)
    } else {
      for (let iy = 0; iy < ny; iy++) {
        const dstY = (y0 + iy) << 10
        const srcY = iy * plane
        for (let iz = 0; iz < nz; iz++) {
          const dstRow = dstY + ((z0 + iz) << 5) + x0
          const srcRow = srcY + iz * nx
          for (let ix = 0; ix < nx; ix++) {
            dst[dstRow + ix] = scratch[srcRow + ix] ? 1 : 0
          }
        }
      }
    }
  }

  /** Resamples obstacle solidity for the whole grid or a world-cell bounding box (e.g. after a blast opens a wall). */
  refreshSolids(isSolid: SolidSampler, bounds?: SmokeBounds, boxSampler?: SolidBoxSampler): void {
    const x0 = bounds ? Math.max(0, Math.floor((bounds.minX - this.originX) / SMOKE_CELL_SIZE)) : 0
    const x1 = bounds ? Math.min(N - 1, Math.floor((bounds.maxX - this.originX) / SMOKE_CELL_SIZE)) : N - 1
    const y0 = bounds ? Math.max(0, Math.floor((bounds.minY - this.originY) / SMOKE_CELL_SIZE)) : 0
    const y1 = bounds ? Math.min(N - 1, Math.floor((bounds.maxY - this.originY) / SMOKE_CELL_SIZE)) : N - 1
    const z0 = bounds ? Math.max(0, Math.floor((bounds.minZ - this.originZ) / SMOKE_CELL_SIZE)) : 0
    const z1 = bounds ? Math.min(N - 1, Math.floor((bounds.maxZ - this.originZ) / SMOKE_CELL_SIZE)) : N - 1
    if (x0 > x1 || y0 > y1 || z0 > z1) return
    this.maskDirty = true
    const solid = this.solid
    const ox = this.originX, oy = this.originY, oz = this.originZ
    if (boxSampler) {
      this.fillSolidSlab(boxSampler, solid, ox, oy, oz, x0, x1, y0, y1, z0, z1, true)
    } else {
      for (let y = y0; y <= y1; y++) {
        const wy = oy + (y + 0.5) * SMOKE_CELL_SIZE
        const yOff = y << 10
        for (let z = z0; z <= z1; z++) {
          const wz = oz + (z + 0.5) * SMOKE_CELL_SIZE
          const row = yOff + (z << 5)
          for (let x = x0; x <= x1; x++) {
            const idx = row + x
            const s = isSolid(ox + (x + 0.5) * SMOKE_CELL_SIZE, wy, wz) ? 1 : 0
            solid[idx] = s
            if (s) {
              this.density[idx] = 0
              this.temp[idx] = 0
              this.pressure[idx] = 0
            }
          }
        }
      }
    }
    this.zeroSolidFaces()
    this.rebuildInvOpen()
  }

  /**
   * Recenters the grid around `(worldX, worldY, worldZ)` snapped to an 8-cell boundary.
   * Overlapping smoke cells are preserved in place; only newly entered cells query `isSolid` (or `boxSampler`).
   */
  recenter(worldX: number, worldY: number, worldZ: number, isSolid: SolidSampler, boxSampler?: SolidBoxSampler): void {
    const newOx = Math.floor((worldX - HALF_SPAN) / SMOKE_CELL_SIZE) * SMOKE_CELL_SIZE
    const newOy = Math.floor((worldY - HALF_SPAN) / SMOKE_CELL_SIZE) * SMOKE_CELL_SIZE
    const newOz = Math.floor((worldZ - HALF_SPAN) / SMOKE_CELL_SIZE) * SMOKE_CELL_SIZE

    if (!this.initialized) {
      this.originX = newOx
      this.originY = newOy
      this.originZ = newOz
      this.initialized = true
      this.clear()
      this.refreshSolids(isSolid, undefined, boxSampler)
      return
    }

    const dx = (newOx - this.originX) / SMOKE_CELL_SIZE
    const dy = (newOy - this.originY) / SMOKE_CELL_SIZE
    const dz = (newOz - this.originZ) / SMOKE_CELL_SIZE
    if (dx === 0 && dy === 0 && dz === 0) return

    this.originX = newOx
    this.originY = newOy
    this.originZ = newOz

    if (Math.abs(dx) >= N || Math.abs(dy) >= N || Math.abs(dz) >= N) {
      this.clear()
      this.refreshSolids(isSolid, undefined, boxSampler)
      return
    }

    this.maskDirty = true
    const dSrc = this.density, tSrc = this.temp, stSrc = this.steam
    const vxSrc = this.vx, vySrc = this.vy, vzSrc = this.vz
    const sSrc = this.solid
    const dDst = this.densityNext, tDst = this.tempNext, stDst = this.steamNext
    const vxDst = this.vxNext, vyDst = this.vyNext, vzDst = this.vzNext
    const sDst = this.solidNext
    const copySteam = this.hasSteam
    let anySteam = false

    let activeCount = 0
    let minX = N, maxX = -1, minY = N, maxY = -1, minZ = N, maxZ = -1
    if (boxSampler) {
      for (let y = 0; y < N; y++) {
        const oy = y + dy
        const dstY = y << 10
        const yIn = oy >= 0 && oy < N
        const srcY = oy << 10
        for (let z = 0; z < N; z++) {
          const oz = z + dz
          const dstRow = dstY + (z << 5)
          const yzIn = yIn && oz >= 0 && oz < N
          const srcRow = srcY + (oz << 5)
          for (let x = 0; x < N; x++) {
            const dst = dstRow + x
            const ox = x + dx
            if (yzIn && ox >= 0 && ox < N) {
              const src = srcRow + ox
              const d = dSrc[src]
              const t = tSrc[src]
              dDst[dst] = d
              tDst[dst] = t
              if (copySteam) {
                const sv = stSrc[src]
                stDst[dst] = sv
                if (sv > 1e-4) anySteam = true
              }
              vxDst[dst] = vxSrc[src]
              vyDst[dst] = vySrc[src]
              vzDst[dst] = vzSrc[src]
              sDst[dst] = sSrc[src]
              if (d > 0.005) activeCount++
              if (d > 1e-4 || t > 1e-4) {
                if (x < minX) minX = x; if (x > maxX) maxX = x
                if (y < minY) minY = y; if (y > maxY) maxY = y
                if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
              }
            } else {
              dDst[dst] = 0
              tDst[dst] = 0
              if (copySteam) stDst[dst] = 0
              vxDst[dst] = 0
              vyDst[dst] = 0
              vzDst[dst] = 0
              sDst[dst] = 0
            }
          }
        }
      }
      // Sample only the newly entered cells in at most 3 disjoint slabs.
      const yOv0 = Math.max(0, -dy), yOv1 = Math.min(N - 1, N - 1 - dy)
      const zOv0 = Math.max(0, -dz), zOv1 = Math.min(N - 1, N - 1 - dz)
      if (dy > 0) this.fillSolidSlab(boxSampler, sDst, newOx, newOy, newOz, 0, N - 1, N - dy, N - 1, 0, N - 1, false)
      else if (dy < 0) this.fillSolidSlab(boxSampler, sDst, newOx, newOy, newOz, 0, N - 1, 0, -dy - 1, 0, N - 1, false)
      if (dz > 0 && yOv0 <= yOv1) this.fillSolidSlab(boxSampler, sDst, newOx, newOy, newOz, 0, N - 1, yOv0, yOv1, N - dz, N - 1, false)
      else if (dz < 0 && yOv0 <= yOv1) this.fillSolidSlab(boxSampler, sDst, newOx, newOy, newOz, 0, N - 1, yOv0, yOv1, 0, -dz - 1, false)
      if (dx > 0 && yOv0 <= yOv1 && zOv0 <= zOv1) this.fillSolidSlab(boxSampler, sDst, newOx, newOy, newOz, N - dx, N - 1, yOv0, yOv1, zOv0, zOv1, false)
      else if (dx < 0 && yOv0 <= yOv1 && zOv0 <= zOv1) this.fillSolidSlab(boxSampler, sDst, newOx, newOy, newOz, 0, -dx - 1, yOv0, yOv1, zOv0, zOv1, false)
    } else {
      for (let y = 0; y < N; y++) {
        const oy = y + dy
        const wy = newOy + (y + 0.5) * SMOKE_CELL_SIZE
        const dstY = y << 10
        const yIn = oy >= 0 && oy < N
        const srcY = oy << 10
        for (let z = 0; z < N; z++) {
          const oz = z + dz
          const wz = newOz + (z + 0.5) * SMOKE_CELL_SIZE
          const dstRow = dstY + (z << 5)
          const yzIn = yIn && oz >= 0 && oz < N
          const srcRow = srcY + (oz << 5)
          for (let x = 0; x < N; x++) {
            const dst = dstRow + x
            const ox = x + dx
            if (yzIn && ox >= 0 && ox < N) {
              const src = srcRow + ox
              const d = dSrc[src]
              const t = tSrc[src]
              dDst[dst] = d
              tDst[dst] = t
              if (copySteam) {
                const sv = stSrc[src]
                stDst[dst] = sv
                if (sv > 1e-4) anySteam = true
              }
              vxDst[dst] = vxSrc[src]
              vyDst[dst] = vySrc[src]
              vzDst[dst] = vzSrc[src]
              sDst[dst] = sSrc[src]
              if (d > 0.005) activeCount++
              if (d > 1e-4 || t > 1e-4) {
                if (x < minX) minX = x; if (x > maxX) maxX = x
                if (y < minY) minY = y; if (y > maxY) maxY = y
                if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
              }
            } else {
              dDst[dst] = 0
              tDst[dst] = 0
              if (copySteam) stDst[dst] = 0
              vxDst[dst] = 0
              vyDst[dst] = 0
              vzDst[dst] = 0
              sDst[dst] = isSolid(newOx + (x + 0.5) * SMOKE_CELL_SIZE, wy, wz) ? 1 : 0
            }
          }
        }
      }
    }

    this.density = dDst; this.densityNext = dSrc
    this.temp = tDst; this.tempNext = tSrc
    if (copySteam) {
      this.steam = stDst; this.steamNext = stSrc
      this.hasSteam = anySteam
    }
    this.vx = vxDst; this.vxNext = vxSrc
    this.vy = vyDst; this.vyNext = vySrc
    this.vz = vzDst; this.vzNext = vzSrc
    this.solid = sDst; this.solidNext = sSrc
    this.pressure.fill(0)
    this._activeCount = activeCount
    this.actMinX = minX; this.actMaxX = maxX
    this.actMinY = minY; this.actMaxY = maxY
    this.actMinZ = minZ; this.actMaxZ = maxZ
    this.active = maxX >= minX
    this.zeroSolidFaces()
    this.rebuildInvOpen()
  }

  /** Injects smoke density and heat (and optional velocity in world cells/s) at a finest world-cell coordinate. */
  inject(worldX: number, worldY: number, worldZ: number, density: number, temp: number, vx = 0, vy = 0, vz = 0): void {
    const idx = this.cellIndex(worldX, worldY, worldZ)
    if (idx < 0 || this.solid[idx]) return
    const nextD = Math.min(4.0, this.density[idx] + density)
    if (nextD > 0.005 && this.density[idx] <= 0.005) this._activeCount++
    if (density < 0) this.maskDirty = true
    this.density[idx] = nextD
    this.temp[idx] = Math.min(6.0, Math.max(this.temp[idx], temp) + temp * 0.25)
    const x = idx & 31, z = (idx >> 5) & 31, y = idx >> 10
    if (this.density[idx] >= MIN_VISIBLE_DENSITY) this.markOccupied(x, y, z)
    if (x < this.actMinX) this.actMinX = x; if (x > this.actMaxX) this.actMaxX = x
    if (y < this.actMinY) this.actMinY = y; if (y > this.actMaxY) this.actMaxY = y
    if (z < this.actMinZ) this.actMinZ = z; if (z > this.actMaxZ) this.actMaxZ = z
    if (vx !== 0) {
      const gx = vx / SMOKE_CELL_SIZE
      if (x > 0 && !this.solid[idx - 1]) this.vx[idx] += gx
      if (x < N - 1 && !this.solid[idx + 1]) this.vx[idx + 1] += gx
    }
    if (vy !== 0) {
      const gy = vy / SMOKE_CELL_SIZE
      if (y > 0 && !this.solid[idx - NN]) this.vy[idx] += gy
      if (y < N - 1 && !this.solid[idx + NN]) this.vy[idx + NN] += gy
    }
    if (vz !== 0) {
      const gz = vz / SMOKE_CELL_SIZE
      if (z > 0 && !this.solid[idx - N]) this.vz[idx] += gz
      if (z < N - 1 && !this.solid[idx + N]) this.vz[idx + N] += gz
    }
    this.active = true
  }

  /** Advances the 32^3 MAC grid by `dt` seconds with thermal updraft columns, buoyancy, incompressible wall/ceiling deflection, semi-Lagrangian advection and dissipation. */
  step(dt: number, windX = 0, windZ = 0): void {
    if (dt <= 0) return
    const h = Math.min(dt, 0.1)
    const solid = this.solid
    const density = this.density
    const temp = this.temp
    const vx = this.vx
    const vy = this.vy
    const vz = this.vz
    const div = this.div
    const pressure = this.pressure
    const invOpen = this.invOpen

    // 0. Advance thermal updraft buoyancy columns & inject vertical lift, helical swirl, and steam/heat into open cells.
    if (this._updraftCount > 0) {
      let alive = 0
      const ox = this.originX, oy = this.originY, oz = this.originZ
      for (let ui = 0; ui < MAX_THERMAL_UPDRAFTS; ui++) {
        const u = this.updrafts[ui]
        if (!u.active) continue
        u.age += h
        if (u.age >= u.ttl) {
          u.active = false
          continue
        }
        alive++
        const lifeFrac = u.age / u.ttl
        const lifeW = 1 - lifeFrac * lifeFrac
        const maxR = u.radius * 1.55
        const ux0 = Math.max(1, Math.floor((u.x - maxR - ox) / SMOKE_CELL_SIZE))
        const ux1 = Math.min(N - 2, Math.floor((u.x + maxR - ox) / SMOKE_CELL_SIZE))
        const uy0 = Math.max(1, Math.floor((u.y - oy) / SMOKE_CELL_SIZE))
        const uy1 = Math.min(N - 2, Math.floor((u.y + u.height - oy) / SMOKE_CELL_SIZE))
        const uz0 = Math.max(1, Math.floor((u.z - maxR - oz) / SMOKE_CELL_SIZE))
        const uz1 = Math.min(N - 2, Math.floor((u.z + maxR - oz) / SMOKE_CELL_SIZE))
        if (ux0 > ux1 || uy0 > uy1 || uz0 > uz1) continue

        const liftAccGrid = (u.strength / SMOKE_CELL_SIZE) * h * lifeW
        const swirlGrid = (u.swirl / SMOKE_CELL_SIZE) * Math.min(1, h * 3.0) * lifeW
        const densStep = u.densityRate * h * lifeW
        const isSteam = u.kind === 'steam'

        // Scan column vertical rays per (x, z) so solid ceilings strictly block updraft injection above them.
        for (let z = uz0; z <= uz1; z++) {
          const wz = oz + (z + 0.5) * SMOKE_CELL_SIZE
          const dz = wz - u.z
          const zOff = z << 5
          for (let x = ux0; x <= ux1; x++) {
            const wx = ox + (x + 0.5) * SMOKE_CELL_SIZE
            const dx = wx - u.x
            const rHoriz = Math.hypot(dx, dz)
            if (rHoriz >= maxR) continue
            const invR = rHoriz > 1e-3 ? 1 / rHoriz : 0
            const rx = dx * invR
            const rz = dz * invR
            let blocked = false
            for (let y = uy0; y <= uy1; y++) {
              const i = (y << 10) + zOff + x
              if (solid[i]) {
                blocked = true
                break
              }
              if (blocked) break
              const wy = oy + (y + 0.5) * SMOKE_CELL_SIZE
              const dy = wy - u.y
              if (dy < -SMOKE_CELL_SIZE * 0.5 || dy > u.height) continue
              const hFrac = Math.max(0, Math.min(1, dy / u.height))
              const localR = u.radius * (1 + 0.55 * hFrac)
              if (rHoriz >= localR) continue
              const rNorm = rHoriz / localR
              const radW = (1 - rNorm * rNorm) * (1 - rNorm * rNorm)
              const vertW = (1 - hFrac) * (0.3 + 0.7 * Math.min(1, hFrac * 4.0))
              const w = radW * vertW
              if (w <= 1e-4) continue

              // Upward buoyant acceleration on open MAC y-faces.
              const dv = liftAccGrid * w
              if (!solid[i - NN]) vy[i] = Math.min(MAX_VEL, vy[i] + dv * 0.5)
              if (y < N - 1 && !solid[i + NN]) vy[i + NN] = Math.min(MAX_VEL, vy[i + NN] + dv)

              // Helical vorticity swirl + inward base entrainment on open horizontal faces.
              if (rHoriz > 1e-3 && swirlGrid > 0) {
                const sMag = swirlGrid * w * (0.35 + 0.65 * rNorm)
                const pull = (0.35 - 0.65 * hFrac) * swirlGrid * 0.35 * w
                const dux = (-rz * sMag) - rx * pull
                const duz = (rx * sMag) - rz * pull
                if (!solid[i - 1]) vx[i] = Math.max(-MAX_VEL, Math.min(MAX_VEL, vx[i] + dux * 0.5))
                if (x < N - 1 && !solid[i + 1]) vx[i + 1] = Math.max(-MAX_VEL, Math.min(MAX_VEL, vx[i + 1] + dux * 0.5))
                if (!solid[i - N]) vz[i] = Math.max(-MAX_VEL, Math.min(MAX_VEL, vz[i] + duz * 0.5))
                if (z < N - 1 && !solid[i + N]) vz[i + N] = Math.max(-MAX_VEL, Math.min(MAX_VEL, vz[i + N] + duz * 0.5))
              }

              // Base-concentrated heat & plume density injection.
              const baseW = radW * Math.max(0, 1 - hFrac * 2.5)
              if (baseW > 0.01) {
                if (densStep > 0) {
                  density[i] = Math.min(4.0, density[i] + densStep * baseW)
                }
                temp[i] = Math.min(6.0, Math.max(temp[i], u.temperature * baseW * lifeW))
                if (isSteam) {
                  this.steam[i] = Math.min(1.0, Math.max(this.steam[i], Math.min(1.0, baseW * 1.4)))
                  this.hasSteam = true
                }
              }

              if (x < this.actMinX) this.actMinX = x; if (x > this.actMaxX) this.actMaxX = x
              if (y < this.actMinY) this.actMinY = y; if (y > this.actMaxY) this.actMaxY = y
              if (z < this.actMinZ) this.actMinZ = z; if (z > this.actMaxZ) this.actMaxZ = z
              this.active = true
            }
          }
        }
      }
      this._updraftCount = alive
    }

    if (!this.active || this.actMaxX < this.actMinX) return

    // Active simulation sub-volume expanded by a 2-cell halo for buoyancy, advection & pressure propagation.
    const x0 = Math.max(1, this.actMinX - 2)
    const x1 = Math.min(N - 2, this.actMaxX + 2)
    const y0 = Math.max(1, this.actMinY - 2)
    const y1 = Math.min(N - 2, this.actMaxY + 2)
    const z0 = Math.max(1, this.actMinZ - 2)
    const z1 = Math.min(N - 2, this.actMaxZ + 2)
    // Include +1 trailing faces for MAC divergence on the high side of the active box.
    const fx1 = Math.min(N - 1, x1 + 1)
    const fy1 = Math.min(N - 1, y1 + 1)
    const fz1 = Math.min(N - 1, z1 + 1)

    const wxGrid = windX / SMOKE_CELL_SIZE
    const wzGrid = windZ / SMOKE_CELL_SIZE
    const windBlend = Math.min(0.25, h * 0.45)
    const velKeep = Math.max(0, 1 - VEL_DAMP * h)
    const halfBuoyDt = 0.5 * BUOYANCY * h

    // 1. Apply thermal buoyancy, ambient wind and damping on open MAC faces; zero faces touching solid cells.
    for (let y = y0; y <= fy1; y++) {
      const yOff = y << 10
      for (let z = z0; z <= fz1; z++) {
        const row = yOff + (z << 5)
        for (let x = x0; x <= fx1; x++) {
          const i = row + x
          const si = solid[i]
          if (si || solid[i - 1]) {
            vx[i] = 0
          } else {
            let u = vx[i] * velKeep + (wxGrid - vx[i]) * windBlend
            if (u > MAX_VEL) u = MAX_VEL; else if (u < -MAX_VEL) u = -MAX_VEL
            vx[i] = u
          }
          if (si || solid[i - NN]) {
            vy[i] = 0
          } else {
            let v = vy[i] * velKeep + (temp[i] + temp[i - NN]) * halfBuoyDt
            if (v > MAX_VEL) v = MAX_VEL; else if (v < -MAX_VEL) v = -MAX_VEL
            vy[i] = v
          }
          if (si || solid[i - N]) {
            vz[i] = 0
          } else {
            let w = vz[i] * velKeep + (wzGrid - vz[i]) * windBlend
            if (w > MAX_VEL) w = MAX_VEL; else if (w < -MAX_VEL) w = -MAX_VEL
            vz[i] = w
          }
        }
      }
    }

    // 2. Exact MAC divergence on interior cells (solid faces already hold 0 flux).
    for (let y = y0; y <= y1; y++) {
      const yOff = y << 10
      for (let z = z0; z <= z1; z++) {
        let i = yOff + (z << 5) + x0
        const end = yOff + (z << 5) + x1
        for (; i <= end; i++) {
          if (solid[i]) {
            div[i] = 0
            pressure[i] = 0
          } else {
            div[i] = (vx[i + 1] - vx[i]) + (vy[i + NN] - vy[i]) + (vz[i + N] - vz[i])
            const pWarm = pressure[i] * 0.72
            pressure[i] = (pWarm > 1e-6 || pWarm < -1e-6) ? pWarm : 0
          }
        }
      }
    }

    // 3. Branchless Gauss-Seidel SOR pressure solve: solid cells keep pressure === 0 and invOpen === 0,
    //    so solid neighbors drop out without per-neighbor branches (Neumann BC on walls, Dirichlet on exterior).
    for (let iter = 0; iter < PRESSURE_ITERS; iter++) {
      for (let y = y0; y <= y1; y++) {
        const yOff = y << 10
        for (let z = z0; z <= z1; z++) {
          let i = yOff + (z << 5) + x0
          const end = yOff + (z << 5) + x1
          for (; i <= end; i++) {
            const inv = invOpen[i]
            if (inv === 0) continue
            const sumP = pressure[i + 1] + pressure[i - 1] + pressure[i + NN] + pressure[i - NN] + pressure[i + N] + pressure[i - N]
            pressure[i] += SOR_OMEGA * ((sumP - div[i]) * inv - pressure[i])
          }
        }
      }
    }

    // 4. Project MAC face velocities using 1-cell pressure differences (zero checkerboard decoupling).
    for (let y = y0; y <= fy1; y++) {
      const yOff = y << 10
      for (let z = z0; z <= fz1; z++) {
        let i = yOff + (z << 5) + x0
        const end = yOff + (z << 5) + fx1
        for (; i <= end; i++) {
          const si = solid[i]
          const pi = pressure[i]
          if (!si && !solid[i - 1]) vx[i] -= pi - pressure[i - 1]
          else vx[i] = 0
          if (!si && !solid[i - NN]) vy[i] -= pi - pressure[i - NN]
          else vy[i] = 0
          if (!si && !solid[i - N]) vz[i] -= pi - pressure[i - N]
          else vz[i] = 0
        }
      }
    }

    // 5. Wall-safe semi-Lagrangian advection of density, temperature (and steam when active) + passive dissipation.
    //    Momentum stays in MAC faces (driven by buoyancy + pressure projection + viscous damping),
    //    avoiding 3x redundant velocity trilinear interpolations and cutting numerical dissipation.
    const dDst = this.densityNext
    const tDst = this.tempNext
    const stSrc = this.steam
    const stDst = this.steamNext
    const advectSteam = this.hasSteam
    let anySteam = false
    this.occupancy.fill(0)
    this.maskDirty = false
    dDst.fill(0)
    tDst.fill(0)
    if (advectSteam) stDst.fill(0)

    const dDecay = Math.exp(-DENSITY_DECAY * h)
    const tDecay = Math.exp(-TEMP_DECAY * h)
    const stDecay = Math.exp(-STEAM_DECAY * h)
    const maxStep = 0.95
    let activeCount = 0
    let minX = N, maxX = -1, minY = N, maxY = -1, minZ = N, maxZ = -1

    for (let y = y0; y <= y1; y++) {
      const yOff = y << 10
      for (let z = z0; z <= z1; z++) {
        const row = yOff + (z << 5)
        for (let x = x0; x <= x1; x++) {
          const i = row + x
          if (solid[i]) continue

          let dx = -0.5 * (vx[i] + vx[i + 1]) * h
          let dy = -0.5 * (vy[i] + vy[i + NN]) * h
          let dz = -0.5 * (vz[i] + vz[i + N]) * h

          // Fast path for stationary cells: decay in place with zero trilinear loads.
          if (dx > -1e-5 && dx < 1e-5 && dy > -1e-5 && dy < 1e-5 && dz > -1e-5 && dz < 1e-5) {
            const d = density[i] * dDecay
            const t = temp[i] * tDecay
            if (d > 1e-4) {
              dDst[i] = d
              if (dDst[i] >= MIN_VISIBLE_DENSITY) this.markOccupied(x, y, z)
              if (d > 0.005) activeCount++
              if (x < minX) minX = x; if (x > maxX) maxX = x
              if (y < minY) minY = y; if (y > maxY) maxY = y
              if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
            }
            if (t > 1e-4) {
              tDst[i] = t
              if (x < minX) minX = x; if (x > maxX) maxX = x
              if (y < minY) minY = y; if (y > maxY) maxY = y
              if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
            }
            if (advectSteam) {
              const sv = stSrc[i] * stDecay
              if (sv > 1e-4) { stDst[i] = sv; anySteam = true }
            }
            continue
          }

          // Clamp backtrace < 1 cell and block against adjacent solid faces so smoke never tunnels
          // across a 1-cell-thick ceiling or wall.
          if (dx > maxStep) dx = maxStep; else if (dx < -maxStep) dx = -maxStep
          if (dy > maxStep) dy = maxStep; else if (dy < -maxStep) dy = -maxStep
          if (dz > maxStep) dz = maxStep; else if (dz < -maxStep) dz = -maxStep
          if (dx > 0 && solid[i + 1]) dx = 0
          else if (dx < 0 && solid[i - 1]) dx = 0
          if (dy > 0 && solid[i + NN]) dy = 0
          else if (dy < 0 && solid[i - NN]) dy = 0
          if (dz > 0 && solid[i + N]) dz = 0
          else if (dz < 0 && solid[i - N]) dz = 0

          const sx = x + dx
          const sy = y + dy
          const sz = z + dz
          const cx = sx | 0
          const cy = sy | 0
          const cz = sz | 0
          const fx = sx - cx
          const fy = sy - cy
          const fz = sz - cz
          const ix0 = 1 - fx, iy0 = 1 - fy, iz0 = 1 - fz

          const c000 = cx + (cz << 5) + (cy << 10)
          const c100 = c000 + 1
          const c001 = c000 + N
          const c101 = c001 + 1
          const c010 = c000 + NN
          const c110 = c010 + 1
          const c011 = c010 + N
          const c111 = c011 + 1

          const w000 = ix0 * iy0 * iz0
          const w100 = fx * iy0 * iz0
          const w001 = ix0 * iy0 * fz
          const w101 = fx * iy0 * fz
          const w010 = ix0 * fy * iz0
          const w110 = fx * fy * iz0
          const w011 = ix0 * fy * fz
          const w111 = fx * fy * fz

          const d = (
            density[c000] * w000 + density[c100] * w100 + density[c001] * w001 + density[c101] * w101 +
            density[c010] * w010 + density[c110] * w110 + density[c011] * w011 + density[c111] * w111
          ) * dDecay
          const t = (
            temp[c000] * w000 + temp[c100] * w100 + temp[c001] * w001 + temp[c101] * w101 +
            temp[c010] * w010 + temp[c110] * w110 + temp[c011] * w011 + temp[c111] * w111
          ) * tDecay

          if (d > 1e-4) {
            dDst[i] = d
            if (dDst[i] >= MIN_VISIBLE_DENSITY) this.markOccupied(x, y, z)
            if (d > 0.005) activeCount++
            if (x < minX) minX = x; if (x > maxX) maxX = x
            if (y < minY) minY = y; if (y > maxY) maxY = y
            if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
          }
          if (t > 1e-4) {
            tDst[i] = t
            if (x < minX) minX = x; if (x > maxX) maxX = x
            if (y < minY) minY = y; if (y > maxY) maxY = y
            if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
          }
          if (advectSteam) {
            const sv = (
              stSrc[c000] * w000 + stSrc[c100] * w100 + stSrc[c001] * w001 + stSrc[c101] * w101 +
              stSrc[c010] * w010 + stSrc[c110] * w110 + stSrc[c011] * w011 + stSrc[c111] * w111
            ) * stDecay
            if (sv > 1e-4) { stDst[i] = sv; anySteam = true }
          }
        }
      }
    }

    this.density = dDst; this.densityNext = density
    this.temp = tDst; this.tempNext = temp
    if (advectSteam) {
      this.steam = stDst; this.steamNext = stSrc
      this.hasSteam = anySteam
    }
    this._activeCount = activeCount
    this.actMinX = minX; this.actMaxX = maxX
    this.actMinY = minY; this.actMaxY = maxY
    this.actMinZ = minZ; this.actMaxZ = maxZ
    this.active = maxX >= minX || this._updraftCount > 0
  }

  /** Extracts up to `maxOut` densest visible smoke cells in finest world-cell coordinates for `puffs.ts`. */
  samplePuffs(maxOut: number): SmokePuffSample[] {
    if (!this.active || maxOut <= 0 || this.actMaxX < this.actMinX) return []
    const density = this.density
    const solid = this.solid
    const idxBuf = this.sampleIdx
    let found = 0
    for (let y = this.actMinY; y <= this.actMaxY; y++) {
      const yOff = y << 10
      for (let z = this.actMinZ; z <= this.actMaxZ; z++) {
        let i = yOff + (z << 5) + this.actMinX
        const end = yOff + (z << 5) + this.actMaxX
        for (; i <= end; i++) {
          if (!solid[i] && density[i] >= MIN_VISIBLE_DENSITY) idxBuf[found++] = i
        }
      }
    }
    if (found === 0) return []
    const slice = idxBuf.subarray(0, found)
    if (found > maxOut) {
      slice.sort((a, b) => density[b] - density[a])
      found = maxOut
    }
    const out: SmokePuffSample[] = new Array(found)
    const ox = this.originX, oy = this.originY, oz = this.originZ
    const temp = this.temp, vx = this.vx, vy = this.vy, vz = this.vz
    const steam = this.hasSteam ? this.steam : null
    for (let k = 0; k < found; k++) {
      const idx = slice[k]
      const x = idx & 31
      const z = (idx >> 5) & 31
      const y = idx >> 10
      const d = density[idx]
      const uc = x < N - 1 ? 0.5 * (vx[idx] + vx[idx + 1]) : vx[idx]
      const vc = y < N - 1 ? 0.5 * (vy[idx] + vy[idx + NN]) : vy[idx]
      const wc = z < N - 1 ? 0.5 * (vz[idx] + vz[idx + N]) : vz[idx]
      out[k] = {
        x: ox + (x + 0.5) * SMOKE_CELL_SIZE,
        y: oy + (y + 0.5) * SMOKE_CELL_SIZE,
        z: oz + (z + 0.5) * SMOKE_CELL_SIZE,
        density: d,
        temp: temp[idx],
        vx: uc * SMOKE_CELL_SIZE,
        vy: vc * SMOKE_CELL_SIZE,
        vz: wc * SMOKE_CELL_SIZE,
        size: SMOKE_CELL_SIZE * (0.72 + 0.36 * Math.min(1, d)),
        ...(steam ? { steam: steam[idx] } : {}),
      }
    }
    return out
  }

  private zeroSolidFaces(): void {
    const solid = this.solid
    const vx = this.vx, vy = this.vy, vz = this.vz
    for (let y = 1; y < N; y++) {
      const yOff = y << 10
      for (let z = 1; z < N; z++) {
        const row = yOff + (z << 5)
        for (let x = 1; x < N; x++) {
          const i = row + x
          const si = solid[i]
          if (si || solid[i - 1]) vx[i] = 0
          if (si || solid[i - NN]) vy[i] = 0
          if (si || solid[i - N]) vz[i] = 0
        }
      }
    }
  }

  private rebuildInvOpen(): void {
    const solid = this.solid
    const invOpen = this.invOpen
    invOpen.fill(0)
    for (let y = 1; y < N - 1; y++) {
      const yOff = y << 10
      for (let z = 1; z < N - 1; z++) {
        const row = yOff + (z << 5)
        for (let x = 1; x < N - 1; x++) {
          const i = row + x
          if (solid[i]) continue
          const open = 6 - solid[i + 1] - solid[i - 1] - solid[i + NN] - solid[i - NN] - solid[i + N] - solid[i - N]
          invOpen[i] = open > 0 ? 1 / open : 0
        }
      }
    }
  }
}

// ── GPU Compute 32^3 Eulerian Buoyant Fire/Smoke Solver & Volumetric Raymarcher (#1568) ──────────────────

const GPU_SMOKE_STEP_UNIFORM_BYTES = 160
const GPU_SMOKE_RENDER_UNIFORM_BYTES = 160
const GPU_SMOKE_EMITTER_STRIDE = 12 // 3 x vec4f = 48 bytes
const GPU_SMOKE_SOLID_WORDS = TOTAL >>> 5 // 1024 u32 bitmask words (4 KiB)

export interface GpuSmokeEmitter {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly radius: number
  readonly height: number
  readonly densityRate: number
  readonly temperature: number
  readonly upwardVel: number
  readonly swirl: number
  /** 0 = fire/smoke, 1 = steam, 2 = dark oil/vent smoke. */
  readonly kind?: number
  readonly ttl?: number
}

export interface GpuSmokeStepParams {
  readonly eye: readonly [number, number, number]
  readonly dt: number
  readonly time: number
  /** Wind velocity XZ in world cells/s (10 cells/s = 1 m/s). */
  readonly windXZ?: readonly [number, number]
  /** Optional L0 voxel octree for GPU solid obstacle sampling (walls, ceilings, broken windows). */
  readonly voxelWorld?: VoxelCollisionWorld | null
  readonly reset?: boolean
  readonly timestampWrites?: GPUComputePassTimestampWrites
}

export interface GpuSmokeDrawParams {
  readonly view: View
  readonly size: readonly [number, number]
  readonly depthView: GPUTextureView
  readonly time: number
  readonly sunDir: readonly [number, number, number]
  readonly day: number
  readonly withReactive?: boolean
  /** Cells from the eye to the player on foot it stands behind: smoke before them is thinned. Left out or 0, none is (#3196). */
  readonly runner?: number
}

export interface GpuSmokeStats {
  readonly active: boolean
  readonly enabled: boolean
  readonly emitterCount: number
  readonly dispatches: number
  readonly draws: number
  readonly origin: readonly [number, number, number]
}

export interface GpuSmokeGrid {
  /** Adds or refreshes a buoyant fire/smoke/steam emitter in world 10 cm cells. */
  addEmitter(emitter: GpuSmokeEmitter): void
  /** Convenience: injects a blast fireball + smoke plume emitter at world coords. */
  addBlastPlume(x: number, y: number, z: number, radiusCells: number): void
  /** Marks the solid obstacle bitmask dirty (call after voxel blasts/carves so smoke vents through new openings). */
  markSolidsDirty(): void
  /** Uploads an explicit 32^3 CPU solid mask (0/1 per cell, `x + 32*z + 1024*y`) for headless/unit tests. */
  uploadSolidMask(solidBytes: Uint8Array): void
  /** Runs the GPU compute 32^3 Eulerian advection + pressure solve. Returns false (0 ms) when idle. */
  step(encoder: GPUCommandEncoder, params: GpuSmokeStepParams): boolean
  /** Records the hardware-trilinear volumetric fire/smoke raymarch into the active merged render pass. */
  record(pass: GPURenderPassEncoder, params: GpuSmokeDrawParams): boolean
  /** True when active emitters or live smoke require compute/draw; false lets callers skip at 0 ms. */
  readonly active: boolean
  readonly enabled: boolean
  setEnabled(enabled: boolean): void
  reset(): void
  /** Reads back current 32^3 scalars `(density, temp, steam, soot)` & velocities `(vx, vy, vz, 0)` in `x + 32*z + 1024*y` order. */
  readbackState(): Promise<{ scalars: Float32Array; velocities: Float32Array }>
  /** Hardware-filterable 32^3 `rgba16float` 3D volume texture. */
  readonly volumeView: GPUTextureView
  stats(): GpuSmokeStats
  destroy(): void
}

export const GPU_SMOKE_COMPUTE_WGSL = /* wgsl */ `
struct SmokeStepU {
  // x: dt (clamped s), y: buoyancy, z: vorticityEps, w: velDamp
  phys: vec4f,
  // x: densityDecay, y: tempDecay, z: steamDecay, w: maxVel
  decay: vec4f,
  // xy: windXZ (grid cells/s), z: time, w: resetFlag (1 = clear)
  windTime: vec4f,
  // xyz: integer camera recenter shift (grid cells), w: emitterCount
  shiftCount: vec4i,
  // xyz: grid world origin (cells), w: cellSize (8)
  gridOrigin: vec4i,
  // xyz: l0 voxel origin (cells), w: slots
  voxOrigin: vec4i,
  // xyz: l0 box size (cells), w: useVoxelSolids (0/1)
  voxBox: vec4u,
  // xyz: l0 wrap, w: 0
  voxWrap: vec4u,
  // xyz: l0 grid, w: 0
  voxGrid: vec4u,
  // x: jacobiOmega, y: pad, z: pad, w: pad
  extra: vec4f,
}

struct SmokeEmit {
  // xyz: local grid coords (0..32), w: radius (grid cells)
  posRad: vec4f,
  // x: height (grid cells), y: densityRate, z: temp, w: upwardVel (grid cells/s)
  rates: vec4f,
  // x: swirl, y: kind (0=fire,1=steam,2=vent), z: pad, w: pad
  swirlKind: vec4f,
}

@group(0) @binding(0) var<uniform> u: SmokeStepU;
@group(0) @binding(1) var scalarIn: texture_3d<f32>;
@group(0) @binding(2) var scalarOut: texture_storage_3d<rgba16float, write>;
@group(0) @binding(3) var velIn: texture_3d<f32>;
@group(0) @binding(4) var velOut: texture_storage_3d<rgba16float, write>;
@group(0) @binding(5) var<storage, read> pressIn: array<f32>;
@group(0) @binding(6) var<storage, read_write> pressOut: array<f32>;
@group(0) @binding(7) var<storage, read_write> solidBits: array<u32>;

@group(1) @binding(0) var<storage, read> emitters: array<SmokeEmit>;
@group(1) @binding(1) var linSamp: sampler;
@group(1) @binding(2) var<storage, read> voxPool: array<u32>;
@group(1) @binding(3) var<storage, read> voxTop: array<u32>;

const SN: i32 = 32;
const SNN: i32 = 1024;
const S_UNIFORM_BIT: u32 = 0x80000000u;

fn sIdx(x: i32, y: i32, z: i32) -> u32 {
  return u32(x + (z << 5) + (y << 10));
}

fn sFinite(v: f32) -> f32 {
  return select(0.0, v, v == v && abs(v) < 1e6);
}

fn sIsSolid(x: i32, y: i32, z: i32) -> bool {
  if (x < 0 || y < 0 || z < 0 || x >= SN || y >= SN || z >= SN) { return false; }
  let i = sIdx(x, y, z);
  return ((solidBits[i >> 5u] >> (i & 31u)) & 1u) != 0u;
}

fn sHasBit64(lo: u32, hi: u32, i: u32) -> bool {
  return ((select(lo, hi, i >= 32u) >> (i & 31u)) & 1u) != 0u;
}

${pagedLeafWgsl('voxPool')}
fn sBeforeBit64(lo: u32, hi: u32, i: u32) -> u32 {
  if (i >= 32u) { return countOneBits(lo) + countOneBits(hi & ((1u << (i - 32u)) - 1u)); }
  return countOneBits(lo & ((1u << i) - 1u));
}

fn sVoxSolid(worldCell: vec3i) -> bool {
  let c = worldCell - u.voxOrigin.xyz;
  let boxSize = u.voxBox.xyz;
  if (any(c < vec3i(0)) || any(c >= vec3i(boxSize))) { return false; }
  let grid = u.voxGrid.xyz;
  let wrap = u.voxWrap.xyz;
  let slots = u32(u.voxOrigin.w);
  let w = (vec3u(c >> vec3u(6u)) + wrap) % max(grid, vec3u(1u));
  let sup = w >> vec3u(2u);
  let at = slots + 2u * (sup.x + (grid.x >> 2u) * (sup.z + (grid.z >> 2u) * sup.y));
  if (!sHasBit64(voxTop[at], voxTop[at + 1u], (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) { return false; }
  let entry = voxTop[w.x + grid.x * (w.z + grid.z * w.y)];
  if (entry == 0u) { return false; }
  var kind = 0u;
  if ((entry & S_UNIFORM_BIT) != 0u) {
    kind = entry & 0xffffu;
  } else {
    let rootLo = voxPool[entry];
    let rootHi = voxPool[entry + 1u];
    let cm = vec3u(c >> vec3u(4u)) & vec3u(3u);
    let rbit = cm.x + 4u * cm.z + 16u * cm.y;
    if (!sHasBit64(rootLo, rootHi, rbit)) { return false; }
    let mid = entry + (voxPool[entry + 2u] & 0xfffffu) + 4u * sBeforeBit64(rootLo, rootHi, rbit);
    let mInfo = voxPool[mid + 3u];
    if ((mInfo & S_UNIFORM_BIT) != 0u) {
      kind = mInfo & 0xffffu;
    } else {
      let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
      let midLo = voxPool[mid];
      let midHi = voxPool[mid + 1u];
      let mbit = cl.x + 4u * cl.z + 16u * cl.y;
      if (!sHasBit64(midLo, midHi, mbit)) { return false; }
      let leaf = leafNode(entry + (voxPool[mid + 2u] & 0xfffffu), sBeforeBit64(midLo, midHi, mbit));
      let lInfo = voxPool[leaf + 3u];
      if ((lInfo & S_UNIFORM_BIT) != 0u) {
        kind = lInfo & 0xffffu;
      } else {
        let leafLo = voxPool[leaf];
        let leafHi = voxPool[leaf + 1u];
        let cc = vec3u(c) & vec3u(3u);
        let cell = cc.x + 4u * cc.z + 16u * cc.y;
        if (!sHasBit64(leafLo, leafHi, cell)) { return false; }
        kind = pagedKind(leaf, cell);
      }
    }
  }
  let mat = kind & 15u;
  return kind != 0u && mat != 5u;
}

// Pass 0 (dirty-only): builds 1024-word bit-packed solid mask directly from L0 voxel octree.
// Probes center + 8 interior octant points per 8x8x8 smoke cell so thin 20-40 cm walls & window frames are never missed.
@compute @workgroup_size(64, 1, 1)
fn cs_smoke_solids(@builtin(global_invocation_id) gid: vec3u) {
  let wordIdx = gid.x;
  if (wordIdx >= ${GPU_SMOKE_SOLID_WORDS}u) { return; }
  if (u.voxBox.w == 0u) {
    solidBits[wordIdx] = 0u;
    return;
  }
  let z = i32(wordIdx & 31u);
  let y = i32(wordIdx >> 5u);
  let step = u.gridOrigin.w;
  let wy0 = u.gridOrigin.y + y * step;
  let wz0 = u.gridOrigin.z + z * step;
  let mid = step >> 1;
  let lo = max(step >> 3, 1);
  let hi = max(step - lo - 1, mid);
  var mask = 0u;
  for (var x = 0; x < 32; x++) {
    let wx0 = u.gridOrigin.x + x * step;
    var anySolid = sVoxSolid(vec3i(wx0 + mid, wy0 + mid, wz0 + mid));
    if (!anySolid) {
      // Check 8 octant sub-samples inside the 80 cm cell so thin walls block smoke cleanly while open windows stay open.
      anySolid =
        sVoxSolid(vec3i(wx0 + lo, wy0 + lo, wz0 + lo)) ||
        sVoxSolid(vec3i(wx0 + hi, wy0 + lo, wz0 + lo)) ||
        sVoxSolid(vec3i(wx0 + lo, wy0 + hi, wz0 + lo)) ||
        sVoxSolid(vec3i(wx0 + hi, wy0 + hi, wz0 + lo)) ||
        sVoxSolid(vec3i(wx0 + lo, wy0 + lo, wz0 + hi)) ||
        sVoxSolid(vec3i(wx0 + hi, wy0 + lo, wz0 + hi)) ||
        sVoxSolid(vec3i(wx0 + lo, wy0 + hi, wz0 + hi)) ||
        sVoxSolid(vec3i(wx0 + hi, wy0 + hi, wz0 + hi));
    }
    if (anySolid) {
      mask |= (1u << u32(x));
    }
  }
  solidBits[wordIdx] = mask;
}

fn sLoadScalar(x: i32, y: i32, z: i32) -> vec4f {
  if (x < 0 || y < 0 || z < 0 || x >= SN || y >= SN || z >= SN) { return vec4f(0.0); }
  let v = textureLoad(scalarIn, vec3i(x, y, z), 0);
  return vec4f(
    clamp(sFinite(v.x), 0.0, 8.0),
    clamp(sFinite(v.y), 0.0, 10.0),
    clamp(sFinite(v.z), 0.0, 4.0),
    clamp(sFinite(v.w), 0.0, 4.0),
  );
}

fn sLoadVel(x: i32, y: i32, z: i32) -> vec3f {
  if (x < 0 || y < 0 || z < 0 || x >= SN || y >= SN || z >= SN) { return vec3f(0.0); }
  if (sIsSolid(x, y, z)) { return vec3f(0.0); }
  let v = textureLoad(velIn, vec3i(x, y, z), 0).xyz;
  let mv = u.decay.w;
  return clamp(vec3f(sFinite(v.x), sFinite(v.y), sFinite(v.z)), vec3f(-mv), vec3f(mv));
}

fn sCurlAt(x: i32, y: i32, z: i32) -> vec3f {
  let vR = sLoadVel(x + 1, y, z);
  let vL = sLoadVel(x - 1, y, z);
  let vU = sLoadVel(x, y + 1, z);
  let vD = sLoadVel(x, y - 1, z);
  let vF = sLoadVel(x, y, z + 1);
  let vB = sLoadVel(x, y, z - 1);
  return 0.5 * vec3f(
    (vU.z - vD.z) - (vF.y - vB.y),
    (vF.x - vB.x) - (vR.z - vL.z),
    (vR.y - vL.y) - (vU.x - vD.x),
  );
}

// Pass 1 (fused Project + Advect + Forces):
//   1) Projects previous frame's forced velocity against warm-started pressure (pressIn),
//   2) CFL-clamped solid-safe hardware-trilinear advection of scalars + velocity (with collocated ceiling/wall inflow),
//   3) Decay, emitter injection, thermal buoyancy, ceiling lateral deflection, wind entrainment & vorticity swirl.
// Paired with Pass 2 (1 warm-started damped Jacobi pressure iteration per frame), this runs in 2 compute dispatches
// over L2-resident rgba16float 3D textures.
@compute @workgroup_size(8, 4, 4)
fn cs_smoke_step_advect_forces(@builtin(global_invocation_id) gid: vec3u) {
  let x = i32(gid.x);
  let y = i32(gid.y);
  let z = i32(gid.z);
  if (x >= SN || y >= SN || z >= SN) { return; }

  if (u.windTime.w > 0.5 || sIsSolid(x, y, z)) {
    textureStore(scalarOut, vec3i(x, y, z), vec4f(0.0));
    textureStore(velOut, vec3i(x, y, z), vec4f(0.0));
    return;
  }

  // Cache 6 neighbor solidity bits once per thread.
  let solR = sIsSolid(x + 1, y, z);
  let solL = sIsSolid(x - 1, y, z);
  let solU = sIsSolid(x, y + 1, z);
  let solD = sIsSolid(x, y - 1, z);
  let solF = sIsSolid(x, y, z + 1);
  let solB = sIsSolid(x, y, z - 1);

  let sx = x + u.shiftCount.x;
  let sy = y + u.shiftCount.y;
  let sz = z + u.shiftCount.z;
  let inPrev = sx >= 0 && sy >= 0 && sz >= 0 && sx < SN && sy < SN && sz < SN;
  let mv = u.decay.w;
  let dt = max(u.phys.x, 1e-4);

  // 1. Pressure projection of previous frame's forced velocity.
  var vel = vec3f(0.0);
  if (inPrev) {
    let pIdx = sIdx(sx, sy, sz);
    let pC = sFinite(pressIn[pIdx]);
    let pR = select(sFinite(pressIn[sIdx(min(sx + 1, SN - 1), sy, sz)]), pC, sx + 1 >= SN || solR);
    let pL = select(sFinite(pressIn[sIdx(max(sx - 1, 0), sy, sz)]), pC, sx - 1 < 0 || solL);
    let pU = select(sFinite(pressIn[sIdx(sx, min(sy + 1, SN - 1), sz)]), pC, sy + 1 >= SN || solU);
    let pD = select(sFinite(pressIn[sIdx(sx, max(sy - 1, 0), sz)]), pC, sy - 1 < 0 || solD);
    let pF = select(sFinite(pressIn[sIdx(sx, sy, min(sz + 1, SN - 1))]), pC, sz + 1 >= SN || solF);
    let pB = select(sFinite(pressIn[sIdx(sx, sy, max(sz - 1, 0))]), pC, sz - 1 < 0 || solB);
    vel = sLoadVel(sx, sy, sz) - 0.5 * vec3f(pR - pL, pU - pD, pF - pB);
  }
  if (solR && vel.x > 0.0) { vel.x = 0.0; }
  if (solL && vel.x < 0.0) { vel.x = 0.0; }
  if (solU && vel.y > 0.0) { vel.y = 0.0; }
  if (solD && vel.y < 0.0) { vel.y = 0.0; }
  if (solF && vel.z > 0.0) { vel.z = 0.0; }
  if (solB && vel.z < 0.0) { vel.z = 0.0; }
  vel = clamp(vec3f(sFinite(vel.x), sFinite(vel.y), sFinite(vel.z)), vec3f(-mv), vec3f(mv));

  // Preserve collocated inflow into air cells adjacent to solid ceilings/walls so rising plumes pool
  // beneath ceilings and jet cleanly through broken window openings without zero-velocity stalling.
  var traceVel = vel;
  if (solU && !solD) { traceVel.y = max(traceVel.y, sLoadVel(sx, sy - 1, sz).y * 0.92); }
  if (solR && !solL) { traceVel.x = max(traceVel.x, sLoadVel(sx - 1, sy, sz).x * 0.85); }
  if (solL && !solR) { traceVel.x = min(traceVel.x, sLoadVel(sx + 1, sy, sz).x * 0.85); }
  if (solF && !solB) { traceVel.z = max(traceVel.z, sLoadVel(sx, sy, sz - 1).z * 0.85); }
  if (solB && !solF) { traceVel.z = min(traceVel.z, sLoadVel(sx, sy, sz + 1).z * 0.85); }

  // 2. CFL-clamped backtrace (< 0.95 cell/step, blocked across solid boundaries) + single hardware trilinear tap.
  var back = clamp(traceVel * dt, vec3f(-0.95), vec3f(0.95));
  if (back.x > 0.0 && solL) { back.x = 0.0; }
  if (back.x < 0.0 && solR) { back.x = 0.0; }
  if (back.y > 0.0 && solD) { back.y = 0.0; }
  if (back.y < 0.0 && solU) { back.y = 0.0; }
  if (back.z > 0.0 && solB) { back.z = 0.0; }
  if (back.z < 0.0 && solF) { back.z = 0.0; }

  var sc = vec4f(0.0);
  if (inPrev) {
    let samplePos = clamp(vec3f(f32(sx) + 0.5, f32(sy) + 0.5, f32(sz) + 0.5) - back, vec3f(0.5), vec3f(f32(SN) - 0.5));
    let uvw = samplePos * (1.0 / f32(SN));
    sc = textureSampleLevel(scalarIn, linSamp, uvw, 0.0);
    let sampledV = textureSampleLevel(velIn, linSamp, uvw, 0.0).xyz;
    vel = mix(vel, sampledV, 0.72);
  }

  // Decay + soft outer-edge fade so smoke exits the 25.6 m volume cleanly without hard box faces.
  let edge = min(min(min(x, y), z), min(min(SN - 1 - x, SN - 1 - y), SN - 1 - z));
  let borderDamp = select(0.76, 1.0, edge > 0);
  sc.x = clamp(sFinite(sc.x * u.decay.x * borderDamp), 0.0, 6.0);
  sc.y = clamp(sFinite(sc.y * u.decay.y * borderDamp), 0.0, 8.0);
  sc.z = clamp(sFinite(sc.z * u.decay.z * borderDamp), 0.0, 4.0);
  sc.w = clamp(sFinite(sc.w * u.decay.x * borderDamp), 0.0, 4.0);
  if (sc.x < 0.002) { sc.x = 0.0; }
  if (sc.y < 0.004) { sc.y = 0.0; }
  if (sc.z < 0.002) { sc.z = 0.0; }

  // 3. Inject active thermal fire/steam/vent emitters.
  let pf = vec3f(f32(x) + 0.5, f32(y) + 0.5, f32(z) + 0.5);
  let eCount = u.shiftCount.w;
  for (var i = 0; i < eCount; i++) {
    let em = emitters[i];
    let dXZ = pf.xz - em.posRad.xz;
    let dy = pf.y - em.posRad.y;
    let rad = max(em.posRad.w, 0.75);
    let hReach = max(em.rates.x, 1.5);
    if (dy >= -0.8 && dy <= hReach) {
      let r2 = dot(dXZ, dXZ);
      let spreadR = rad * (1.0 + max(dy, 0.0) * 0.08);
      if (r2 < spreadR * spreadR * 2.25) {
        let rFade = exp(-r2 / max(spreadR * spreadR * 0.55, 0.25));
        let hT = clamp(dy / hReach, 0.0, 1.0);
        let baseWeight = exp(-max(dy, 0.0) * 0.75) * rFade;
        let colWeight = (1.0 - hT) * rFade;
        let kind = i32(em.swirlKind.y + 0.5);

        sc.x = min(6.0, sc.x + em.rates.y * baseWeight * dt);
        sc.y = min(8.0, sc.y + em.rates.z * baseWeight * dt);
        if (kind == 1) {
          sc.z = min(4.0, sc.z + em.rates.y * 0.9 * baseWeight * dt);
        } else if (kind == 2) {
          sc.w = min(4.0, sc.w + em.rates.y * 0.7 * baseWeight * dt);
        }
        vel.y += em.rates.w * colWeight * dt;
        let rLen = sqrt(max(r2, 1e-4));
        let tang = vec2f(-dXZ.y, dXZ.x) / rLen;
        vel.x += tang.x * em.swirlKind.x * colWeight * dt;
        vel.z += tang.y * em.swirlKind.x * colWeight * dt;
      }
    }
  }

  // 4. Thermal buoyancy, ceiling-jet lateral spreading toward open windows/doors, wind entrainment & vorticity swirl.
  let buoyAcc = sc.y * u.phys.y;
  if (solU) {
    let belowVy = select(0.0, max(0.0, sLoadVel(sx, sy - 1, sz).y), inPrev && !solD);
    let ceilDrive = buoyAcc * 0.75 + belowVy * 2.4;
    let openX = select(0.0, 1.0, !solR) - select(0.0, 1.0, !solL);
    let openZ = select(0.0, 1.0, !solF) - select(0.0, 1.0, !solB);
    let wLen = max(length(u.windTime.xy), 0.5);
    let wDir = u.windTime.xy / wLen;
    vel.x += (openX * 0.45 + wDir.x * 1.15) * ceilDrive * dt;
    vel.z += (openZ * 0.45 + wDir.y * 1.15) * ceilDrive * dt;
  } else {
    vel.y += buoyAcc * dt;
  }

  // Aerodynamic wind entrainment: smoke & warm ceiling air couple cleanly into exterior wind (0.5 s time constant).
  let smokePresence = clamp(sc.x * 1.6 + sc.z * 1.6 + sc.y * 0.45 + 0.18, 0.0, 1.0);
  let windAlpha = clamp(1.85 * smokePresence * dt, 0.0, 0.45);
  vel.x += (u.windTime.x - vel.x) * windAlpha;
  vel.z += (u.windTime.y - vel.z) * windAlpha;

  // Fast 6-neighbor curl vorticity swirl (skip quiescent empty air).
  if (u.phys.z > 0.001 && (sc.x + sc.y + sc.z > 0.015 || dot(vel, vel) > 0.08) && sx > 0 && sx < SN - 1 && sy > 0 && sy < SN - 1 && sz > 0 && sz < SN - 1) {
    let wC = sCurlAt(sx, sy, sz);
    let wLen = length(wC);
    if (wLen > 0.05) {
      let swirlAxis = cross(vec3f(0.0, 1.0, 0.0), wC) / wLen;
      vel += clamp(swirlAxis * (min(wLen, 6.0) * u.phys.z * 0.35), vec3f(-10.0), vec3f(10.0)) * dt;
    }
  }

  vel *= u.phys.w;
  if (solR && vel.x > 0.0) { vel.x = 0.0; }
  if (solL && vel.x < 0.0) { vel.x = 0.0; }
  if (solU && vel.y > 0.0) { vel.y = 0.0; }
  if (solD && vel.y < 0.0) { vel.y = 0.0; }
  if (solF && vel.z > 0.0) { vel.z = 0.0; }
  if (solB && vel.z < 0.0) { vel.z = 0.0; }
  vel = clamp(vec3f(sFinite(vel.x), sFinite(vel.y), sFinite(vel.z)), vec3f(-mv), vec3f(mv));

  textureStore(scalarOut, vec3i(x, y, z), sc);
  textureStore(velOut, vec3i(x, y, z), vec4f(vel, 0.0));
}

// Pass 2: fused discrete divergence + warm-started damped Jacobi pressure solve (reads updated velIn & pressIn).
@compute @workgroup_size(8, 4, 4)
fn cs_smoke_div_press(@builtin(global_invocation_id) gid: vec3u) {
  let x = i32(gid.x);
  let y = i32(gid.y);
  let z = i32(gid.z);
  if (x >= SN || y >= SN || z >= SN) { return; }
  let idx = sIdx(x, y, z);
  if (u.windTime.w > 0.5 || sIsSolid(x, y, z)) {
    pressOut[idx] = 0.0;
    return;
  }

  let solR = sIsSolid(x + 1, y, z);
  let solL = sIsSolid(x - 1, y, z);
  let solU = sIsSolid(x, y + 1, z);
  let solD = sIsSolid(x, y - 1, z);
  let solF = sIsSolid(x, y, z + 1);
  let solB = sIsSolid(x, y, z - 1);

  let vR = select(sLoadVel(x + 1, y, z).x, 0.0, solR);
  let vL = select(sLoadVel(x - 1, y, z).x, 0.0, solL);
  let vU = select(sLoadVel(x, y + 1, z).y, 0.0, solU);
  let vD = select(sLoadVel(x, y - 1, z).y, 0.0, solD);
  let vF = select(sLoadVel(x, y, z + 1).z, 0.0, solF);
  let vB = select(sLoadVel(x, y, z - 1).z, 0.0, solB);
  let div = clamp(sFinite(0.5 * ((vR - vL) + (vU - vD) + (vF - vB))), -48.0, 48.0);

  let warmDamp = 0.78;
  let sx = x + u.shiftCount.x;
  let sy = y + u.shiftCount.y;
  let sz = z + u.shiftCount.z;
  let inPrev = sx >= 0 && sy >= 0 && sz >= 0 && sx < SN && sy < SN && sz < SN;
  let pC = select(0.0, sFinite(pressIn[sIdx(sx, sy, sz)]) * warmDamp, inPrev);
  var sumP = 0.0;
  var openN = 0.0;
  if (x + 1 < SN && !solR) { sumP += select(0.0, sFinite(pressIn[sIdx(sx + 1, sy, sz)]) * warmDamp, inPrev && sx + 1 < SN); openN += 1.0; }
  if (x - 1 >= 0 && !solL) { sumP += select(0.0, sFinite(pressIn[sIdx(sx - 1, sy, sz)]) * warmDamp, inPrev && sx - 1 >= 0); openN += 1.0; }
  if (y + 1 < SN && !solU) { sumP += select(0.0, sFinite(pressIn[sIdx(sx, sy + 1, sz)]) * warmDamp, inPrev && sy + 1 < SN); openN += 1.0; }
  if (y - 1 >= 0 && !solD) { sumP += select(0.0, sFinite(pressIn[sIdx(sx, sy - 1, sz)]) * warmDamp, inPrev && sy - 1 >= 0); openN += 1.0; }
  if (z + 1 < SN && !solF) { sumP += select(0.0, sFinite(pressIn[sIdx(sx, sy, sz + 1)]) * warmDamp, inPrev && sz + 1 < SN); openN += 1.0; }
  if (z - 1 >= 0 && !solB) { sumP += select(0.0, sFinite(pressIn[sIdx(sx, sy, sz - 1)]) * warmDamp, inPrev && sz - 1 >= 0); openN += 1.0; }
  if (openN <= 0.5) {
    pressOut[idx] = 0.0;
    return;
  }
  let pGoal = (sumP - div) / openN;
  let omega = clamp(u.extra.x, 0.5, 1.0);
  pressOut[idx] = clamp(sFinite(mix(pC, pGoal, omega)), -64.0, 64.0);
}
`

export const GPU_SMOKE_RENDER_WGSL = /* wgsl */ `
struct SmokeRenderU {
  eyeTan: vec4f,      // xyz: eye rel anchor, w: tanHalf
  rightAspect: vec4f, // xyz: right, w: aspect
  upTime: vec4f,      // xyz: up, w: time
  fwdDay: vec4f,      // xyz: forward, w: day
  sunNear: vec4f,     // xyz: unit sunDir, w: nearPlane
  boxMin: vec4f,      // xyz: volume min corner rel anchor, w: invSpan (1 / 256)
  boxMax: vec4f,      // xyz: volume max corner rel anchor, w: cellSize (8)
  viewSize: vec4f,    // xy: viewport size (to.size), z: stepCount, w: cells from the eye to the player to keep clear (0: no one)
  sunColor: vec4f,    // rgb: linear sun light, w: pad
  skyColor: vec4f,    // rgb: linear sky ambient, w: pad
}

@group(0) @binding(0) var<uniform> u: SmokeRenderU;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var volumeTex: texture_3d<f32>;
@group(0) @binding(3) var linSamp: sampler;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VsOut {
  let xy = vec2f(f32((vid << 1u) & 2u), f32(vid & 2u));
  var out: VsOut;
  out.pos = vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(xy.x, 1.0 - xy.y);
  return out;
}

fn ignSmoke(px: vec2f, t: f32) -> f32 {
  let jitter = fract(t * 17.31) * 5.588238;
  return fract(52.9829189 * fract(dot(px + vec2f(jitter), vec2f(0.06711056, 0.00583715))));
}

// Smoke between the lens and a player on foot is thinned, or a camera inside the plume sees them through a flat brown
// veil (#3196). It goes by how far they are from the eye (viewSize.w, 0 for no one to keep clear: nothing is thinned), so
// with the eye close behind them what lies beyond is whole. At the chase eye's 47 cells it is thin to 30 and whole from 64,
// and never whole later than that: there a blast seen from the street begins. A share always stays, so the room still looks
// smoky and no clear bubble shows.
const LENS_BEYOND = 1.36; // whole from this many times the player's distance
const LENS_WHOLE = 64.0;  // or from here, the nearer of the two
const LENS_THIN = 0.47;   // thin up to this much of the way to where it is whole
const LENS_LEFT = 0.15;

fn evalSmokeVolume(in: VsOut) -> vec4f {
  let ndc = vec2f(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0);
  let rd = normalize(
    u.fwdDay.xyz +
    u.rightAspect.xyz * (ndc.x * u.rightAspect.w * u.eyeTan.w) +
    u.upTime.xyz * (ndc.y * u.eyeTan.w)
  );
  let ro = u.eyeTan.xyz;

  // Ray-AABB intersection against the 25.6 m smoke volume.
  let safeRd = select(rd, vec3f(1e-5), abs(rd) < vec3f(1e-5));
  let invRd = 1.0 / safeRd;
  let t0 = (u.boxMin.xyz - ro) * invRd;
  let t1 = (u.boxMax.xyz - ro) * invRd;
  let tMinV = min(t0, t1);
  let tMaxV = max(t0, t1);
  let tEnter = max(max(tMinV.x, max(tMinV.y, tMinV.z)), u.sunNear.w);
  let tExit = min(tMaxV.x, min(tMaxV.y, tMaxV.z));
  if (tExit <= tEnter) {
    return vec4f(0.0);
  }

  // Soft depth termination against unified reversed-Z scene depth.
  let maxPx = vec2i(max(i32(u.viewSize.x) - 1, 0), max(i32(u.viewSize.y) - 1, 0));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), maxPx);
  let rawD = textureLoad(depthTex, px, 0);
  let fwdDist = select(1e6, u.sunNear.w / rawD, rawD > 1e-6);
  let sceneRayT = fwdDist / max(dot(rd, u.fwdDay.xyz), 0.15);
  let tEnd = min(tExit, sceneRayT);
  if (tEnd <= tEnter) {
    return vec4f(0.0);
  }

  let steps = clamp(i32(u.viewSize.z), 12, 48);
  let span = tEnd - tEnter;
  let stepLen = span / f32(steps);
  let dither = ignSmoke(in.pos.xy, u.upTime.w);

  let sunDir = u.sunNear.xyz;
  let cosTheta = dot(rd, sunDir);
  let g = 0.52;
  let hg = (1.0 - g * g) / (4.0 * 3.14159265 * pow(max(1.0 + g * g - 2.0 * g * cosTheta, 0.08), 1.5));
  let phase = 0.35 + 0.65 * clamp(hg, 0.0, 2.5);

  var accRgb = vec3f(0.0);
  var trans = 1.0;
  let invSpan = u.boxMin.w;
  // (No sample is nearer than the near plane, one cell: past a ramp that ends at a thousandth of one, all are whole.)
  let lensWhole = clamp(u.viewSize.w * LENS_BEYOND, 1e-3, LENS_WHOLE);

  for (var i = 0; i < 48; i++) {
    if (i >= steps || trans < 0.02) { break; }
    let t = tEnter + (f32(i) + dither) * stepLen;
    let p = ro + rd * t;
    let uvw = (p - u.boxMin.xyz) * invSpan;
    let v = textureSampleLevel(volumeTex, linSamp, uvw, 0.0);
    let dens = v.x + v.z * 0.72;
    let temp = v.y;
    if (dens > 0.015 || temp > 0.25) {
      let softScene = smoothstep(0.0, 6.0, sceneRayT - t);
      let lens = mix(LENS_LEFT, 1.0, smoothstep(lensWhole * LENS_THIN, lensWhole, t));
      let sigma = (dens * 0.145 + max(temp - 0.3, 0.0) * 0.055) * softScene * lens;
      let sampleAlpha = 1.0 - exp(-sigma * stepLen);

      // Cheap directional self-shadow step toward the sun for billowing volume depth.
      let sunUvw = clamp(uvw + sunDir * 0.09, vec3f(0.01), vec3f(0.99));
      let sunOcc = textureSampleLevel(volumeTex, linSamp, sunUvw, 0.0).x;
      let sunTrans = exp(-sunOcc * 1.45);

      let steamFrac = clamp(v.z / max(dens, 0.01), 0.0, 1.0);
      let sootFrac = clamp(v.w * 0.4 + smoothstep(0.15, 1.4, dens) * 0.35, 0.0, 0.78);
      let smokeBase = mix(vec3f(0.16, 0.17, 0.20) * (1.0 - sootFrac * 0.52), vec3f(0.84, 0.88, 0.94), steamFrac);
      let litSmoke = smokeBase * (u.skyColor.rgb * (0.42 + 0.58 * uvw.y) + u.sunColor.rgb * sunTrans * phase);

      // Linear HDR blackbody fire emission inside hot core (exceeds bloom threshold cleanly).
      let hot = clamp((temp - 0.28) * 0.44, 0.0, 1.0);
      let fireRgb = mix(
        mix(vec3f(1.5, 0.26, 0.02), vec3f(4.2, 1.55, 0.14), smoothstep(0.0, 0.55, hot)),
        vec3f(7.2, 5.4, 2.5),
        smoothstep(0.55, 1.0, hot),
      ) * (hot * hot) * softScene * lens;

      accRgb += trans * (litSmoke * sampleAlpha + fireRgb * (stepLen * 0.075));
      trans *= (1.0 - sampleAlpha);
    }
  }

  let alpha = clamp(1.0 - trans, 0.0, 0.96);
  return vec4f(accRgb, alpha);
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4f {
  return evalSmokeVolume(in);
}

struct SmokeReactOut {
  @location(0) color: vec4f,
  @location(1) reactive: f32,
}

@fragment
fn fs_react(in: VsOut) -> SmokeReactOut {
  let c = evalSmokeVolume(in);
  var out: SmokeReactOut;
  out.color = c;
  out.reactive = clamp(c.a * 1.1, 0.0, 0.92);
  return out;
}
`

export interface GpuSmokeOptions {
  readonly colorFormat: GPUTextureFormat
  readonly enabled?: boolean
}

/**
 * Creates the GPU compute 32^3 Eulerian buoyant smoke/fire solver & volumetric raymarcher (#1568).
 * Self-idles at 0 ms when no active fires/plumes exist, and disables cleanly on Mobile/Low.
 */
export async function createGpuSmokeGrid(
  device: GPUDevice,
  options: GpuSmokeOptions,
): Promise<GpuSmokeGrid> {
  const [compMod, rendMod] = await Promise.all([
    shader(device, 'gpu-smoke-compute', GPU_SMOKE_COMPUTE_WGSL),
    shader(device, 'gpu-smoke-render', GPU_SMOKE_RENDER_WGSL),
  ])

  // Group 0: 3 storage buffers + 2 sampled 3D textures + 2 write-only rgba16float 3D storage textures + 1 uniform.
  // Keeping scalars & velocities in 256 KiB rgba16float 3D textures halves memory bandwidth (L2-resident),
  // enables single-tap hardware 3D trilinear advection, and eliminates any separate render-volume copy!
  const simBgl0 = device.createBindGroupLayout({
    label: 'gpu-smoke-sim-bgl0',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const simBgl1 = device.createBindGroupLayout({
    label: 'gpu-smoke-sim-bgl1',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } }, // emitters
      { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
    ],
  })
  const solidsBgl0 = device.createBindGroupLayout({
    label: 'gpu-smoke-solids-bgl0',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const solidsBgl1Vox = device.createBindGroupLayout({
    label: 'gpu-smoke-solids-vox-bgl1',
    entries: [
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    ],
  })

  const solidsLayout = device.createPipelineLayout({ bindGroupLayouts: [solidsBgl0, solidsBgl1Vox] })
  const simLayout = device.createPipelineLayout({ bindGroupLayouts: [simBgl0, simBgl1] })

  const rendBgl = device.createBindGroupLayout({
    label: 'gpu-smoke-render-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  })
  const rendLayout = device.createPipelineLayout({ bindGroupLayouts: [rendBgl] })

  const premulBlend: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  }
  const maxBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'max' }

  const [solidsPipe, stepPipe, divPressPipe, rendPipe, rendReactPipe] = await Promise.all([
    createComputePipelineAsync(device, { label: 'gpu-smoke-solids', layout: solidsLayout, compute: { module: compMod, entryPoint: 'cs_smoke_solids' } }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, { label: 'gpu-smoke-step-advect-forces', layout: simLayout, compute: { module: compMod, entryPoint: 'cs_smoke_step_advect_forces' } }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, { label: 'gpu-smoke-div-press', layout: simLayout, compute: { module: compMod, entryPoint: 'cs_smoke_div_press' } }, { warmPhase: 'first5m', minTier: 'med' }),
    createRenderPipelineAsync(device, {
      label: 'gpu-smoke-render',
      layout: rendLayout,
      vertex: { module: rendMod, entryPoint: 'vs' },
      fragment: { module: rendMod, entryPoint: 'fs', targets: [{ format: options.colorFormat, blend: premulBlend }] },
      primitive: { topology: 'triangle-list' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createRenderPipelineAsync(device, {
      label: 'gpu-smoke-render-react',
      layout: rendLayout,
      vertex: { module: rendMod, entryPoint: 'vs' },
      fragment: {
        module: rendMod,
        entryPoint: 'fs_react',
        targets: [
          { format: options.colorFormat, blend: premulBlend },
          { format: REACTIVE_FORMAT, blend: { color: maxBlend, alpha: maxBlend } },
        ],
      },
      primitive: { topology: 'triangle-list' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
  ])

  const pressBytes = TOTAL * 4
  const bufUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
  const texUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
  const scalarTexs: [GPUTexture, GPUTexture] = [
    device.createTexture({ label: 'gpu-smoke-scalar-0', size: [N, N, N], dimension: '3d', format: 'rgba16float', usage: texUsage }),
    device.createTexture({ label: 'gpu-smoke-scalar-1', size: [N, N, N], dimension: '3d', format: 'rgba16float', usage: texUsage }),
  ]
  const scalarViews: [GPUTextureView, GPUTextureView] = [
    scalarTexs[0].createView({ dimension: '3d' }),
    scalarTexs[1].createView({ dimension: '3d' }),
  ]
  const velTexs: [GPUTexture, GPUTexture] = [
    device.createTexture({ label: 'gpu-smoke-vel-0', size: [N, N, N], dimension: '3d', format: 'rgba16float', usage: texUsage }),
    device.createTexture({ label: 'gpu-smoke-vel-1', size: [N, N, N], dimension: '3d', format: 'rgba16float', usage: texUsage }),
  ]
  const velViews: [GPUTextureView, GPUTextureView] = [
    velTexs[0].createView({ dimension: '3d' }),
    velTexs[1].createView({ dimension: '3d' }),
  ]
  const pressBufs: [GPUBuffer, GPUBuffer] = [
    device.createBuffer({ label: 'gpu-smoke-press-0', size: pressBytes, usage: bufUsage }),
    device.createBuffer({ label: 'gpu-smoke-press-1', size: pressBytes, usage: bufUsage }),
  ]
  const solidBuf = device.createBuffer({ label: 'gpu-smoke-solids', size: GPU_SMOKE_SOLID_WORDS * 4, usage: bufUsage })
  const emitterBuf = device.createBuffer({
    label: 'gpu-smoke-emitters',
    size: MAX_THERMAL_UPDRAFTS * GPU_SMOKE_EMITTER_STRIDE * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const stepUniformBuf = device.createBuffer({ label: 'gpu-smoke-step-u', size: GPU_SMOKE_STEP_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const rendUniformBuf = device.createBuffer({ label: 'gpu-smoke-rend-u', size: GPU_SMOKE_RENDER_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const dummyVoxBuf = device.createBuffer({ label: 'gpu-smoke-dummy-vox', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })

  const linSamp = device.createSampler({
    label: 'gpu-smoke-lin',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
  })

  // Pre-build ping-pong bind groups for all 8 (sPing, vPing, pPing) combinations so zero bind groups allocate per frame.
  const simBg0Cache: GPUBindGroup[] = []
  for (let mask = 0; mask < 8; mask++) {
    const sp = mask & 1
    const vp = (mask >> 1) & 1
    const pp = (mask >> 2) & 1
    simBg0Cache.push(
      device.createBindGroup({
        label: `gpu-smoke-sim-bg0-${mask}`,
        layout: simBgl0,
        entries: [
          { binding: 0, resource: { buffer: stepUniformBuf } },
          { binding: 1, resource: scalarViews[sp] },
          { binding: 2, resource: scalarViews[1 - sp] },
          { binding: 3, resource: velViews[vp] },
          { binding: 4, resource: velViews[1 - vp] },
          { binding: 5, resource: { buffer: pressBufs[pp] } },
          { binding: 6, resource: { buffer: pressBufs[1 - pp] } },
          { binding: 7, resource: { buffer: solidBuf } },
        ],
      }),
    )
  }
  const simBg1 = device.createBindGroup({
    label: 'gpu-smoke-sim-bg1',
    layout: simBgl1,
    entries: [
      { binding: 0, resource: { buffer: emitterBuf } },
      { binding: 1, resource: linSamp },
    ],
  })
  const solidsBg0 = device.createBindGroup({
    label: 'gpu-smoke-solids-bg0',
    layout: solidsBgl0,
    entries: [
      { binding: 0, resource: { buffer: stepUniformBuf } },
      { binding: 7, resource: { buffer: solidBuf } },
    ],
  })

  let solidsVoxCache: { pool: GPUBuffer; top: GPUBuffer; group: GPUBindGroup } | null = null
  const solidsBg1For = (pool: GPUBuffer, top: GPUBuffer) => {
    if (!solidsVoxCache || solidsVoxCache.pool !== pool || solidsVoxCache.top !== top) {
      solidsVoxCache = {
        pool,
        top,
        group: device.createBindGroup({
          label: 'gpu-smoke-solids-vox-bg1',
          layout: solidsBgl1Vox,
          entries: [
            { binding: 2, resource: { buffer: pool } },
            { binding: 3, resource: { buffer: top } },
          ],
        }),
      }
    }
    return solidsVoxCache.group
  }

  let rendBgCache: { depth: GPUTextureView; groups: [GPUBindGroup, GPUBindGroup] } | null = null
  const rendBgFor = (depth: GPUTextureView, sp: number) => {
    if (!rendBgCache || rendBgCache.depth !== depth) {
      rendBgCache = {
        depth,
        groups: [
          device.createBindGroup({
            label: 'gpu-smoke-rend-bg-0',
            layout: rendBgl,
            entries: [
              { binding: 0, resource: { buffer: rendUniformBuf } },
              { binding: 1, resource: depth },
              { binding: 2, resource: scalarViews[0] },
              { binding: 3, resource: linSamp },
            ],
          }),
          device.createBindGroup({
            label: 'gpu-smoke-rend-bg-1',
            layout: rendBgl,
            entries: [
              { binding: 0, resource: { buffer: rendUniformBuf } },
              { binding: 1, resource: depth },
              { binding: 2, resource: scalarViews[1] },
              { binding: 3, resource: linSamp },
            ],
          }),
        ],
      }
    }
    return rendBgCache.groups[sp]
  }

  interface LiveEmit {
    x: number; y: number; z: number
    radius: number; height: number; densityRate: number; temperature: number
    upwardVel: number; swirl: number; kind: number; remaining: number
  }
  const liveEmitters: LiveEmit[] = []
  const stepRaw = new ArrayBuffer(GPU_SMOKE_STEP_UNIFORM_BYTES)
  const stepF32 = new Float32Array(stepRaw)
  const stepI32 = new Int32Array(stepRaw)
  const stepU32 = new Uint32Array(stepRaw)
  const rendRaw = new ArrayBuffer(GPU_SMOKE_RENDER_UNIFORM_BYTES)
  const rendF32 = new Float32Array(rendRaw)
  const emitUpload = new Float32Array(new ArrayBuffer(MAX_THERMAL_UPDRAFTS * GPU_SMOKE_EMITTER_STRIDE * 4))
  const solidUpload = new Uint32Array(new ArrayBuffer(GPU_SMOKE_SOLID_WORDS * 4))

  let enabled = options.enabled ?? true
  let destroyed = false
  let sPing = 0
  let vPing = 0
  let pPing = 0
  let originX = 0
  let originY = 0
  let originZ = 0
  let anchorCenterX = 0
  let anchorCenterY = 0
  let anchorCenterZ = 0
  let hasAnchoredPlume = false
  let initialized = false
  let solidsDirtyFrames = 0
  let hasCustomSolids = false
  let pendingReset = false
  let simTime = 0
  let activeUntil = -1
  let dispatches = 0
  let draws = 0
  const originOut: [number, number, number] = [0, 0, 0]

  const pushEmitter = (em: GpuSmokeEmitter) => {
    if (!enabled || destroyed) return
    const ttl = Math.max(0.1, em.ttl ?? 5.5)
    // Lock volume anchor to the first active plume so expiring emitters never cause mid-fade volume jumps/wipes.
    if (!hasAnchoredPlume || activeUntil <= simTime) {
      anchorCenterX = em.x
      anchorCenterY = em.y + 48
      anchorCenterZ = em.z
      hasAnchoredPlume = true
    }
    // Refresh nearby matching emitter in place to avoid flooding the 24-slot cap.
    for (let i = 0; i < liveEmitters.length; i++) {
      const e = liveEmitters[i]
      if (Math.hypot(e.x - em.x, e.y - em.y, e.z - em.z) < 12 && e.kind === (em.kind ?? 0)) {
        e.x = em.x; e.y = em.y; e.z = em.z
        e.radius = em.radius; e.height = em.height
        e.densityRate = em.densityRate; e.temperature = em.temperature
        e.upwardVel = em.upwardVel; e.swirl = em.swirl
        e.remaining = Math.max(e.remaining, ttl)
        activeUntil = Math.max(activeUntil, simTime + ttl + 7.5)
        return
      }
    }
    if (liveEmitters.length >= MAX_THERMAL_UPDRAFTS) {
      liveEmitters.shift()
    }
    liveEmitters.push({
      x: em.x, y: em.y, z: em.z,
      radius: em.radius, height: em.height,
      densityRate: em.densityRate, temperature: em.temperature,
      upwardVel: em.upwardVel, swirl: em.swirl,
      kind: em.kind ?? 0, remaining: ttl,
    })
    activeUntil = Math.max(activeUntil, simTime + ttl + 7.5)
  }

  return {
    addEmitter: pushEmitter,
    addBlastPlume(x, y, z, radiusCells) {
      const r = Math.max(10, Math.min(radiusCells * 0.9, 44))
      pushEmitter({
        x, y, z,
        radius: r,
        height: Math.min(120, r * 3.8),
        densityRate: 3.4,
        temperature: 4.8,
        upwardVel: 145,
        swirl: 28,
        kind: 0,
        ttl: 3.2,
      })
    },
    markSolidsDirty() {
      // Refresh over 3 frames so newly blasted openings are captured after world.flush() uploads to poolBuffer.
      if (!hasCustomSolids) solidsDirtyFrames = Math.max(solidsDirtyFrames, 3)
    },
    uploadSolidMask(solidBytes) {
      solidUpload.fill(0)
      const len = Math.min(TOTAL, solidBytes.length)
      for (let i = 0; i < len; i++) {
        if (solidBytes[i]) solidUpload[i >> 5] |= 1 << (i & 31)
      }
      device.queue.writeBuffer(solidBuf, 0, solidUpload)
      hasCustomSolids = true
      solidsDirtyFrames = 0
    },
    get active() {
      return enabled && !destroyed && (liveEmitters.length > 0 || activeUntil > simTime)
    },
    get enabled() {
      return enabled
    },
    setEnabled(next) {
      enabled = Boolean(next)
      if (!enabled) {
        liveEmitters.length = 0
        activeUntil = -1
        pendingReset = true
      }
    },
    reset() {
      liveEmitters.length = 0
      activeUntil = -1
      pendingReset = true
      initialized = false
      hasCustomSolids = false
    },
    async readbackState() {
      const f16ToF32 = (h: number) => {
        const s = (h >>> 15) & 1
        const e = (h >>> 10) & 31
        const f = h & 1023
        if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024)
        if (e === 31) return f === 0 ? (s ? -Infinity : Infinity) : NaN
        return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024)
      }
      const bytesPerRow = N * 8 // 256 bytes (exact WebGPU 256-byte alignment!)
      const totalBytes = bytesPerRow * N * N
      const readS = device.createBuffer({ size: totalBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const readV = device.createBuffer({ size: totalBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      try {
        const enc = device.createCommandEncoder()
        enc.copyTextureToBuffer({ texture: scalarTexs[sPing] }, { buffer: readS, bytesPerRow, rowsPerImage: N }, [N, N, N])
        enc.copyTextureToBuffer({ texture: velTexs[vPing] }, { buffer: readV, bytesPerRow, rowsPerImage: N }, [N, N, N])
        device.queue.submit([enc.finish()])
        await Promise.all([readS.mapAsync(GPUMapMode.READ), readV.mapAsync(GPUMapMode.READ)])
        const rawS = new Uint16Array(readS.getMappedRange())
        const rawV = new Uint16Array(readV.getMappedRange())
        const scalars = new Float32Array(TOTAL * 4)
        const velocities = new Float32Array(TOTAL * 4)
        for (let z = 0; z < N; z++) {
          for (let y = 0; y < N; y++) {
            for (let x = 0; x < N; x++) {
              // 3D texture copy layout: x + N*y + N*N*z -> remap to cell order x + N*z + N*N*y.
              const srcO = (x + (y << 5) + (z << 10)) * 4
              const dstO = (x + (z << 5) + (y << 10)) * 4
              for (let c = 0; c < 4; c++) {
                scalars[dstO + c] = f16ToF32(rawS[srcO + c])
                velocities[dstO + c] = f16ToF32(rawV[srcO + c])
              }
            }
          }
        }
        return { scalars, velocities }
      } finally {
        readS.destroy()
        readV.destroy()
      }
    },
    get volumeView() { return scalarViews[sPing] },
    step(encoder, params) {
      if (!enabled || destroyed) return false
      if (params.reset) {
        liveEmitters.length = 0
        activeUntil = -1
        pendingReset = true
        initialized = false
      }
      const isLive = liveEmitters.length > 0 || activeUntil > simTime
      if (!isLive && !pendingReset) {
        return false
      }
      const rawDt = Number.isFinite(params.dt) ? Math.max(0, params.dt) : 0
      if (rawDt <= 0 && !pendingReset) return false
      const dt = Math.max(1 / 240, Math.min(rawDt > 0 ? rawDt : 1 / 60, 0.05))
      simTime += rawDt

      // Hold the anchored plume volume steady throughout its entire linger lifetime (`activeUntil`) so
      // expiring emitters never snap the volume back to the camera and wipe/clip lingering smoke.
      let cx = params.eye[0], cy = params.eye[1], cz = params.eye[2]
      if (!hasCustomSolids && hasAnchoredPlume && activeUntil > simTime) {
        if (Math.hypot(anchorCenterX - cx, anchorCenterY - cy, anchorCenterZ - cz) < 520) {
          cx = anchorCenterX; cy = anchorCenterY; cz = anchorCenterZ
        } else {
          hasAnchoredPlume = false
        }
      } else if (activeUntil <= simTime) {
        hasAnchoredPlume = false
      }
      const snappedX = Math.floor((cx - HALF_SPAN) / SMOKE_CELL_SIZE) * SMOKE_CELL_SIZE
      const snappedY = Math.floor((cy - HALF_SPAN) / SMOKE_CELL_SIZE) * SMOKE_CELL_SIZE
      const snappedZ = Math.floor((cz - HALF_SPAN) / SMOKE_CELL_SIZE) * SMOKE_CELL_SIZE
      let shiftX = 0, shiftY = 0, shiftZ = 0
      if (!initialized || pendingReset) {
        originX = snappedX; originY = snappedY; originZ = snappedZ
        initialized = true
        if (!hasCustomSolids) solidsDirtyFrames = Math.max(solidsDirtyFrames, 1)
      } else {
        shiftX = Math.round((snappedX - originX) / SMOKE_CELL_SIZE)
        shiftY = Math.round((snappedY - originY) / SMOKE_CELL_SIZE)
        shiftZ = Math.round((snappedZ - originZ) / SMOKE_CELL_SIZE)
        if (shiftX !== 0 || shiftY !== 0 || shiftZ !== 0) {
          originX = snappedX; originY = snappedY; originZ = snappedZ
          if (!hasCustomSolids) solidsDirtyFrames = Math.max(solidsDirtyFrames, 1)
          if (Math.abs(shiftX) >= N || Math.abs(shiftY) >= N || Math.abs(shiftZ) >= N) {
            pendingReset = true
            shiftX = 0; shiftY = 0; shiftZ = 0
          }
        }
      }

      // Tick emitter lifetimes & pack active emitters in local grid coordinates.
      let emitCount = 0
      for (let i = liveEmitters.length - 1; i >= 0; i--) {
        const e = liveEmitters[i]
        e.remaining -= dt
        if (e.remaining <= 0) {
          liveEmitters.splice(i, 1)
          continue
        }
        const o = emitCount * GPU_SMOKE_EMITTER_STRIDE
        emitUpload[o + 0] = (e.x - originX) / SMOKE_CELL_SIZE
        emitUpload[o + 1] = (e.y - originY) / SMOKE_CELL_SIZE
        emitUpload[o + 2] = (e.z - originZ) / SMOKE_CELL_SIZE
        emitUpload[o + 3] = e.radius / SMOKE_CELL_SIZE
        emitUpload[o + 4] = e.height / SMOKE_CELL_SIZE
        emitUpload[o + 5] = e.densityRate
        emitUpload[o + 6] = e.temperature
        emitUpload[o + 7] = e.upwardVel / SMOKE_CELL_SIZE
        emitUpload[o + 8] = e.swirl / SMOKE_CELL_SIZE
        emitUpload[o + 9] = e.kind
        emitUpload[o + 10] = 0
        emitUpload[o + 11] = 0
        emitCount++
      }
      if (emitCount > 0) {
        device.queue.writeBuffer(emitterBuf, 0, emitUpload, 0, emitCount * GPU_SMOKE_EMITTER_STRIDE)
      }

      const vox = params.voxelWorld ?? null
      const windX = (params.windXZ?.[0] ?? 8) / SMOKE_CELL_SIZE
      const windZ = (params.windXZ?.[1] ?? 3) / SMOKE_CELL_SIZE

      stepF32[0] = dt
      stepF32[1] = BUOYANCY
      stepF32[2] = 2.6 // vorticity confinement epsilon
      stepF32[3] = Math.exp(-VEL_DAMP * dt)
      stepF32[4] = Math.exp(-DENSITY_DECAY * dt)
      stepF32[5] = Math.exp(-TEMP_DECAY * dt)
      stepF32[6] = Math.exp(-STEAM_DECAY * dt)
      stepF32[7] = MAX_VEL
      stepF32[8] = windX
      stepF32[9] = windZ
      stepF32[10] = params.time
      stepF32[11] = pendingReset ? 1 : 0
      stepI32[12] = shiftX
      stepI32[13] = shiftY
      stepI32[14] = shiftZ
      stepI32[15] = emitCount
      stepI32[16] = originX
      stepI32[17] = originY
      stepI32[18] = originZ
      stepI32[19] = SMOKE_CELL_SIZE
      if (vox) {
        stepI32[20] = Math.round(vox.origin[0])
        stepI32[21] = Math.round(vox.origin[1])
        stepI32[22] = Math.round(vox.origin[2])
        stepI32[23] = vox.slots
        stepU32[24] = vox.grid[0] * 64
        stepU32[25] = vox.grid[1] * 64
        stepU32[26] = vox.grid[2] * 64
        stepU32[27] = 1
        stepU32[28] = vox.wrap[0]
        stepU32[29] = vox.wrap[1]
        stepU32[30] = vox.wrap[2]
        stepU32[31] = 0
        stepU32[32] = vox.grid[0]
        stepU32[33] = vox.grid[1]
        stepU32[34] = vox.grid[2]
        stepU32[35] = 0
      } else {
        for (let k = 20; k < 36; k++) stepU32[k] = 0
      }
      stepF32[36] = 0.85 // Jacobi relaxation omega
      stepF32[37] = 0; stepF32[38] = 0; stepF32[39] = 0
      device.queue.writeBuffer(stepUniformBuf, 0, stepRaw)

      const cp = encoder.beginComputePass(
        params.timestampWrites
          ? { label: 'gpu-smoke-step', timestampWrites: params.timestampWrites }
          : { label: 'gpu-smoke-step' },
      )

      // 0. Dirty-only solid obstacle rebuild from L0 voxel octree.
      if (solidsDirtyFrames > 0 && vox && !hasCustomSolids) {
        cp.setPipeline(solidsPipe)
        cp.setBindGroup(0, solidsBg0)
        cp.setBindGroup(1, solidsBg1For(vox.poolBuffer, vox.topBuffer))
        cp.dispatchWorkgroups(GPU_SMOKE_SOLID_WORDS / 64)
        solidsDirtyFrames--
      }

      // 1. Fused Project + Hardware-Trilinear Advect + Forces/Emitters/Buoyancy/Ceiling-Jet/Vorticity (reads sPing, vPing, pPing -> writes 1-sPing, 1-vPing).
      cp.setPipeline(stepPipe)
      cp.setBindGroup(0, simBg0Cache[sPing | (vPing << 1) | (pPing << 2)])
      cp.setBindGroup(1, simBg1)
      cp.dispatchWorkgroups(N / 8, N / 4, N / 4)
      sPing = 1 - sPing
      vPing = 1 - vPing

      // 2. Fused Divergence + warm-started damped Jacobi pressure solve (reads updated vPing & pPing -> writes 1-pPing).
      cp.setPipeline(divPressPipe)
      cp.setBindGroup(0, simBg0Cache[sPing | (vPing << 1) | (pPing << 2)])
      cp.setBindGroup(1, simBg1)
      cp.dispatchWorkgroups(N / 8, N / 4, N / 4)
      pPing = 1 - pPing

      cp.end()
      pendingReset = false
      dispatches++
      return true
    },
    record(pass, params) {
      if (!enabled || destroyed) return false
      if (liveEmitters.length === 0 && activeUntil <= simTime) return false

      const ax = Math.floor(params.view.eye[0] / 64) * 64
      const ay = Math.floor(params.view.eye[1] / 64) * 64
      const az = Math.floor(params.view.eye[2] / 64) * 64
      const sl = Math.hypot(params.sunDir[0], params.sunDir[1], params.sunDir[2]) || 1
      const day = Math.max(0, Math.min(1, params.day))
      const span = N * SMOKE_CELL_SIZE

      rendF32[0] = params.view.eye[0] - ax
      rendF32[1] = params.view.eye[1] - ay
      rendF32[2] = params.view.eye[2] - az
      rendF32[3] = params.view.tanHalf
      rendF32[4] = params.view.right[0]
      rendF32[5] = params.view.right[1]
      rendF32[6] = params.view.right[2]
      rendF32[7] = params.size[0] / Math.max(1, params.size[1])
      rendF32[8] = params.view.up[0]
      rendF32[9] = params.view.up[1]
      rendF32[10] = params.view.up[2]
      rendF32[11] = params.time
      rendF32[12] = params.view.forward[0]
      rendF32[13] = params.view.forward[1]
      rendF32[14] = params.view.forward[2]
      rendF32[15] = day
      rendF32[16] = params.sunDir[0] / sl
      rendF32[17] = params.sunDir[1] / sl
      rendF32[18] = params.sunDir[2] / sl
      rendF32[19] = NEAR
      rendF32[20] = originX - ax
      rendF32[21] = originY - ay
      rendF32[22] = originZ - az
      rendF32[23] = 1 / span
      rendF32[24] = originX + span - ax
      rendF32[25] = originY + span - ay
      rendF32[26] = originZ + span - az
      rendF32[27] = SMOKE_CELL_SIZE
      rendF32[28] = params.size[0]
      rendF32[29] = params.size[1]
      rendF32[30] = 32
      rendF32[31] = Math.max(0, params.runner ?? 0)
      rendF32[32] = 0.22 + 1.35 * day
      rendF32[33] = 0.20 + 1.25 * day
      rendF32[34] = 0.26 + 1.05 * day
      rendF32[35] = 0
      rendF32[36] = 0.12 + 0.34 * day
      rendF32[37] = 0.16 + 0.42 * day
      rendF32[38] = 0.26 + 0.56 * day
      rendF32[39] = 0

      device.queue.writeBuffer(rendUniformBuf, 0, rendRaw)
      pass.setPipeline(params.withReactive ? rendReactPipe : rendPipe)
      pass.setBindGroup(0, rendBgFor(params.depthView, sPing))
      pass.draw(3)
      draws++
      return true
    },
    stats() {
      originOut[0] = originX
      originOut[1] = originY
      originOut[2] = originZ
      return {
        active: enabled && !destroyed && (liveEmitters.length > 0 || activeUntil > simTime),
        enabled,
        emitterCount: liveEmitters.length,
        dispatches,
        draws,
        origin: originOut,
      }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      scalarTexs[0].destroy(); scalarTexs[1].destroy()
      velTexs[0].destroy(); velTexs[1].destroy()
      pressBufs[0].destroy(); pressBufs[1].destroy()
      solidBuf.destroy()
      emitterBuf.destroy()
      stepUniformBuf.destroy()
      rendUniformBuf.destroy()
      dummyVoxBuf.destroy()
      solidsVoxCache = null
      rendBgCache = null
    },
  }
}
