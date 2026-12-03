// Coarse 32 x 32 x 32 local Eulerian smoke advection grid (#166): tracks smoke density,
// temperature and 3D MAC face velocities at 0.8 m (8 world-cell) resolution around active fires
// and the camera. Queries voxel solidity to pool hot smoke beneath solid ceilings, deflect
// laterally along rooms, and vent cleanly through broken windows and openings.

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
