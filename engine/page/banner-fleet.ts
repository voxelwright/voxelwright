// Fleet message pool, sign-flip text rotation, and click maneuvers for the SF banner planes.
// Pure math and state with zero DOM or WebGPU imports so it is directly unit-tested in Node.

/** The 20 SF-isms displayed on the tow-banner fleet (inspired by sfisms.org). */
export const BANNER_MESSAGES: readonly string[] = [
  'P(doom)',
  'Claude-pilled',
  'Help, my pilot is a clanker',
  'Founder mode',
  'Feel the AGI',
  'GPU-poor',
  'Goblin mode',
  'How much have you raised?',
  'Peptides',
  'Pivot',
  'SF is cooked',
  'Tokenmaxxing',
  "What's your moat?",
  'What are you building?',
  'Reaching PMF',
  'Locked in',
  'Hill climbing',
  'Demon time 😈',
  'Directionally very bad',
  'Claude just killed your startup',
]

export type ManeuverKind = 'pivot' | 'climb' | 'near-miss' | 'roll'

/** Which special click maneuver a banner message triggers, or null for the default click behavior. */
export function maneuverForText(text: string | null | undefined): 'pivot' | 'climb' | 'near-miss' | null {
  if (text === 'Pivot') return 'pivot'
  if (text === 'Hill climbing') return 'climb'
  if (text === 'Directionally very bad') return 'near-miss'
  return null
}

/**
 * Cloth length multiplier for longer banner text so 25–31 character SF-isms remain crisp and readable
 * from Ina Coolbrith Park without changing short/existing labels (<= 15 chars stay 1.0x).
 */
export function clothLengthScale(text: string | null | undefined, upright: boolean): number {
  if (!text || text.length <= 15) return 1
  const extra = text.length - 15
  return 1 + Math.min(upright ? 0.34 : 0.48, extra * (upright ? 0.022 : 0.032))
}

/** Fisher-Yates shuffle in place using `rng`. */
function shuffle<T>(items: T[], rng: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = items[i]
    items[i] = items[j]
    items[j] = tmp
  }
  return items
}

/**
 * Shuffle-bag coordinator shared by all banner planes: guarantees no two planes ever display the same
 * message at the same time and no plane repeats its own previous message back-to-back.
 */
export class MessageDeck {
  private bag: string[] = []
  private readonly pool: readonly string[]
  private readonly rng: () => number

  constructor(pool: readonly string[] = BANNER_MESSAGES, rng: () => number = Math.random) {
    this.pool = pool.length ? pool : BANNER_MESSAGES
    this.rng = rng
  }

  private refill(): void {
    this.bag = shuffle([...this.pool], this.rng)
  }

  /** Picks the next message not in `exclude` (and optionally matching `filter`). */
  pick(exclude: ReadonlySet<string>, filter?: (msg: string) => boolean): string {
    const ok = (m: string) => !exclude.has(m) && (!filter || filter(m))
    const takeFromBag = (): string | null => {
      const idx = this.bag.findIndex(ok)
      if (idx < 0) return null
      const [chosen] = this.bag.splice(idx, 1)
      return chosen
    }
    const first = takeFromBag()
    if (first !== null) return first
    this.refill()
    const second = takeFromBag()
    if (second !== null) return second
    // Fallback if caller excluded the entire pool.
    const any = this.pool.find((m) => !filter || filter(m)) ?? this.pool[0]
    return any
  }

  /**
   * Picks `count` strictly distinct starting messages:
   * - Plane 0 starts on a non-maneuver SF-ism so first-view barrel-roll taps stay consistent on load.
   * - Plane 1 (when present) starts on one of the interactive maneuver SF-isms so one is immediately ready.
   * - Remaining planes pull distinct messages from the shuffled deck.
   */
  deal(count: number): string[] {
    const out: string[] = []
    const used = new Set<string>()
    for (let i = 0; i < count; i++) {
      const filter = i === 0
        ? (m: string) => maneuverForText(m) === null
        : i === 1
          ? (m: string) => maneuverForText(m) !== null
          : undefined
      const msg = this.pick(used, filter)
      used.add(msg)
      out.push(msg)
    }
    return out
  }
}

/**
 * Watches the cloth's viewing angle relative to the camera (`dot(cross(hu, hv), clothAt - eye)` normalized)
 * and fires at the exact frame the sign flips edge-on so text changes seamlessly as the plane turns around.
 */
export class FlipWatcher {
  private side: -1 | 0 | 1 = 0
  private peakCos = 0
  private lastFlipMs = -1e9
  private readonly minPeak: number
  private readonly cooldownMs: number

  constructor(minPeak = 0.2, cooldownMs = 3500) {
    this.minPeak = minPeak
    this.cooldownMs = cooldownMs
  }

  /** Resets tracking to the current viewing side without triggering a flip. */
  sync(cos: number): void {
    this.side = cos >= 0 ? 1 : -1
    this.peakCos = Math.abs(cos)
  }

  /**
   * Advances with the current normalized cloth-facing cosine.
   * Returns `true` on the frame a natural edge-on sign flip occurs and text should advance.
   */
  update(cos: number, nowMs: number, canFlip: boolean, forceFlip = false): boolean {
    if (!canFlip) {
      this.sync(cos)
      return false
    }
    const abs = Math.abs(cos)
    if (this.side === 0) {
      if (abs >= 0.01) {
        this.side = cos >= 0 ? 1 : -1
        this.peakCos = abs
      }
      return false
    }
    const nextSide: -1 | 1 = cos >= 0 ? 1 : -1
    if (nextSide === this.side) {
      if (abs > this.peakCos) this.peakCos = abs
      return false
    }
    // Wait until slightly past zero so numerical jitter right at edge-on cannot double-fire.
    if (abs < 0.005) return false
    const ready = forceFlip
      ? this.peakCos >= 0.08 && nowMs - this.lastFlipMs >= 600
      : this.peakCos >= this.minPeak && nowMs - this.lastFlipMs >= this.cooldownMs
    this.side = nextSide
    this.peakCos = abs
    if (!ready) return false
    this.lastFlipMs = nowMs
    return true
  }
}

/** Cosine between a vertical banner cloth's horizontal normal `(-hu.z, hu.x)` and `(clothAt - eye)`. */
export function clothFacingCos(
  clothAt: readonly [number, number, number],
  clothHu: readonly [number, number, number],
  eye: readonly [number, number, number],
): number {
  const nx = -clothHu[2], nz = clothHu[0]
  const nLen = Math.hypot(nx, nz)
  const dx = clothAt[0] - eye[0], dz = clothAt[2] - eye[2]
  const dLen = Math.hypot(dx, dz)
  return nLen > 1e-4 && dLen > 1e-4 ? (nx * dx + nz * dz) / (nLen * dLen) : 0
}

/**
 * Unit quaternion `[x, y, z, w]` orienting the voxel plane (`+X` nose, `+Y` up, `+Z` right wing):
 * yaw around world `+Y`, then nose-up pitch around local `+Z`, then bank roll around local `+X`.
 */
export function planeQuat(yaw: number, pitch: number, bank: number): [number, number, number, number] {
  const sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2)
  const sp = Math.sin(pitch / 2), cp = Math.cos(pitch / 2)
  const sr = Math.sin(bank / 2), cr = Math.cos(bank / 2)
  // qYaw * qPitch
  const ax = sy * sp, ay = sy * cp, az = cy * sp, aw = cy * cp
  // (qYaw * qPitch) * qRoll
  return [
    aw * sr + ax * cr,
    ay * cr + az * sr,
    az * cr - ay * sr,
    aw * cr - ax * sr,
  ]
}

/** Iconic San Francisco skyscrapers in world 10 cm cells for the "Directionally very bad" near-miss maneuver. */
export interface SkyscraperTarget {
  readonly name: string
  readonly x: number
  readonly z: number
  /** Target approach elevation (cells) along the upper shaft. */
  readonly aimY: number
  /** Building top/spire elevation (cells). */
  readonly topY: number
  /** Minimum safe horizontal radius from tower center (cells) so the plane barely misses without clipping. */
  readonly safeR: number
}

export const SKYSCRAPERS: readonly SkyscraperTarget[] = [
  { name: 'Transamerica Pyramid', x: 525795, z: 667428, aimY: 1850, topY: 2635, safeR: 460 },
  { name: 'Salesforce Tower', x: 530991, z: 673381, aimY: 2550, topY: 3260, safeR: 540 },
  { name: '555 California', x: 524936, z: 670688, aimY: 1950, topY: 2400, safeR: 580 },
]

/** Picks the best iconic skyscraper target: closest in 3D when near downtown, or closest in viewing bearing from `eye`. */
export function pickSkyscraper(
  pos: readonly [number, number, number],
  eye?: readonly [number, number, number],
): SkyscraperTarget {
  if (eye) {
    const px = pos[0] - eye[0], pz = pos[2] - eye[2]
    const pLen = Math.hypot(px, pz)
    if (pLen > 12000) {
      let best = SKYSCRAPERS[0], bestDot = -Infinity
      for (const t of SKYSCRAPERS) {
        const tx = t.x - eye[0], tz = t.z - eye[2]
        const tLen = Math.hypot(tx, tz)
        if (tLen < 100) continue
        const dot = (px * tx + pz * tz) / (pLen * tLen)
        if (dot > bestDot) { bestDot = dot; best = t }
      }
      return best
    }
  }
  let best = SKYSCRAPERS[0], bestDist = Infinity
  for (const t of SKYSCRAPERS) {
    const d = Math.hypot(t.x - pos[0], t.z - pos[2])
    if (d < bestDist) { bestDist = d; best = t }
  }
  return best
}

type Vec3 = [number, number, number]

const smooth = (t: number) => {
  const c = Math.max(0, Math.min(1, t))
  return c * c * (3 - 2 * c)
}

/** Uniform Catmull-Rom interpolation over control points `pts` for normalized parameter `u` in `[0, 1]`. */
function catmullRom(pts: readonly Vec3[], u: number): Vec3 {
  const segs = pts.length - 3
  const scaled = Math.max(0, Math.min(segs - 1e-6, u * segs))
  const i = Math.floor(scaled), t = scaled - i
  const p0 = pts[i], p1 = pts[i + 1], p2 = pts[i + 2], p3 = pts[i + 3]
  const t2 = t * t, t3 = t2 * t
  const evalAxis = (k: 0 | 1 | 2) =>
    0.5 * (
      2 * p1[k]
      + (-p0[k] + p2[k]) * t
      + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2
      + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3
    )
  return [evalAxis(0), evalAxis(1), evalAxis(2)]
}

/** Enforces horizontal clearance around a skyscraper whenever the plane is below its crown + margin. */
function enforceTowerClearance(p: Vec3, tower: SkyscraperTarget): Vec3 {
  if (p[1] >= tower.topY + 220) return p
  const dx = p[0] - tower.x, dz = p[2] - tower.z
  const d = Math.hypot(dx, dz)
  if (d >= tower.safeR) return p
  const inv = d > 1e-3 ? tower.safeR / d : tower.safeR
  return [
    tower.x + (d > 1e-3 ? dx * inv : tower.safeR),
    p[1],
    tower.z + (d > 1e-3 ? dz * inv : 0),
  ]
}

export interface NearMissPlan {
  readonly tower: SkyscraperTarget
  readonly duration: number
  readonly pts: readonly Vec3[]
  readonly swerveSign: 1 | -1
  readonly startEyeDist: number
}

/**
 * Builds a C1-smooth dive-and-swerve trajectory from `(startPos, startFwd)` toward the nearest iconic
 * skyscraper, passing razor-close to its camera-facing corner and pulling up steeply past the crown
 * before seamlessly rejoining `(rejoinPos, rejoinFwd)`.
 */
export function planNearMiss(
  startPos: Vec3,
  startFwd: Vec3,
  rejoinPos: Vec3,
  rejoinFwd: Vec3,
  eye: readonly [number, number, number],
  tower: SkyscraperTarget = pickSkyscraper(startPos),
): NearMissPlan {
  // Direction from tower toward the viewer so the dive and swerve play out clearly in front of the facade.
  let tx = eye[0] - tower.x, tz = eye[2] - tower.z
  const tLen = Math.hypot(tx, tz)
  if (tLen > 10) { tx /= tLen; tz /= tLen } else { tx = -1; tz = 0 }
  // Lateral axis perpendicular to tower->eye.
  const sx = -tz, sz = tx
  // Choose lateral direction so the plane sweeps from its starting side across the face and breaks past the far corner.
  const startSide = (startPos[0] - tower.x) * sx + (startPos[2] - tower.z) * sz
  const dirSign: 1 | -1 = startSide >= 0 ? -1 : 1
  const lx = sx * dirSign, lz = sz * dirSign

  const r = tower.safeR
  const p0: Vec3 = [startPos[0], startPos[1], startPos[2]]
  // W1: mid-dive waypoint roughly halfway to the tower, already losing altitude along the camera sightline so it never rises off-screen.
  const approachX = tower.x + tx * (r + 500) - lx * 950
  const approachZ = tower.z + tz * (r + 500) - lz * 950
  const p1: Vec3 = [
    p0[0] * 0.45 + approachX * 0.55,
    p0[1] * 0.38 + tower.aimY * 0.62,
    p0[2] * 0.45 + approachZ * 0.55,
  ]
  // W2: razor-thin near-miss right outside the tower's safe envelope.
  const p2: Vec3 = enforceTowerClearance([
    tower.x + tx * (r + 90) + lx * (r * 0.45),
    tower.aimY,
    tower.z + tz * (r + 90) + lz * (r * 0.45),
  ], tower)
  // W3: urgent pull-up & knife-edge break clearing just past the crown while staying framed in the sky.
  const p3: Vec3 = enforceTowerClearance([
    tower.x + tx * (r + 320) + lx * (r + 1250),
    tower.topY + 140,
    tower.z + tz * (r + 320) + lz * (r + 1250),
  ], tower)
  // W4: sweeping climb back out to the far orbit along the sightline cone.
  const p4: Vec3 = [
    p3[0] * 0.45 + rejoinPos[0] * 0.55,
    p3[1] * 0.45 + rejoinPos[1] * 0.55,
    p3[2] * 0.45 + rejoinPos[2] * 0.55,
  ]
  const p5: Vec3 = [rejoinPos[0], rejoinPos[1], rejoinPos[2]]
  // Compact ghost endpoints for smooth C1 tangent alignment without Catmull-Rom overshoot.
  const lead = 650
  const pre: Vec3 = [p0[0] - startFwd[0] * lead, p0[1] - startFwd[1] * lead, p0[2] - startFwd[2] * lead]
  const post: Vec3 = [p5[0] + rejoinFwd[0] * lead, p5[1] + rejoinFwd[1] * lead, p5[2] + rejoinFwd[2] * lead]
  const startEyeDist = Math.max(500, Math.hypot(p0[0] - eye[0], p0[1] - eye[1], p0[2] - eye[2]))

  return {
    tower,
    duration: 8.2,
    pts: [pre, p0, p1, p2, p3, p4, p5, post],
    swerveSign: dirSign,
    startEyeDist,
  }
}

export interface ManeuverSample {
  pos: Vec3
  vel: Vec3
  extraBank: number
  /** Scale multiplier (relative to orbit cell/banner size) so close-in dives stay proportional to skyscrapers. */
  scale: number
  waveBoost: number
}

/** Evaluates a `NearMissPlan` at normalized progress `u` in `[0, 1]`. */
export function sampleNearMiss(
  plan: NearMissPlan,
  u: number,
  eye: readonly [number, number, number],
): ManeuverSample {
  const c = Math.max(0, Math.min(1, u))
  const eps = 0.004
  const pos = enforceTowerClearance(catmullRom(plan.pts, c), plan.tower)
  const ahead = enforceTowerClearance(catmullRom(plan.pts, Math.min(1, c + eps)), plan.tower)
  const behind = enforceTowerClearance(catmullRom(plan.pts, Math.max(0, c - eps)), plan.tower)
  const span = (Math.min(1, c + eps) - Math.max(0, c - eps)) * plan.duration
  const vel: Vec3 = [
    (ahead[0] - behind[0]) / Math.max(1e-4, span),
    (ahead[1] - behind[1]) / Math.max(1e-4, span),
    (ahead[2] - behind[2]) / Math.max(1e-4, span),
  ]
  // Dramatic knife-edge bank peaking right as the plane swerves past the tower (u ≈ 0.42..0.64).
  const swervePulse = Math.exp(-(((c - 0.50) / 0.14) ** 2))
  const diveBank = Math.exp(-(((c - 0.18) / 0.14) ** 2)) * 0.45
  const extraBank = plan.swerveSign * (swervePulse * 1.25 - diveBank)
  // Scale smoothly with camera distance during the dive so the plane looks true-to-scale beside the skyscraper.
  const curEyeDist = Math.max(400, Math.hypot(pos[0] - eye[0], pos[1] - eye[1], pos[2] - eye[2]))
  const distRatio = Math.max(0.32, Math.min(1, curEyeDist / plan.startEyeDist))
  const blend = Math.sin(Math.PI * c) ** 0.7
  const scale = 1 - (1 - distRatio) * blend
  const waveBoost = swervePulse * 9 + diveBank * 4
  return { pos, vel, extraBank, scale, waveBoost }
}

export interface PivotPlan {
  readonly duration: number
  readonly p0: Vec3
  readonly v0: Vec3
  readonly p1: Vec3
  readonly v1: Vec3
  readonly bulge: Vec3
  readonly bankSign: 1 | -1
}

/**
 * Builds a banked 180-degree U-turn from `(p0, fwd0)` onto the reversed orbit `(p1, fwd1)`.
 * Curves laterally out into a teardrop arc so the plane visibly banks around instead of reversing on a line.
 */
export function planPivot(
  p0: Vec3,
  fwd0: Vec3,
  p1: Vec3,
  fwd1: Vec3,
  speedCells: number,
  radiusCells: number,
): PivotPlan {
  const duration = 2.6
  // Turn outward horizontally perpendicular to current flight direction.
  const hLen = Math.hypot(fwd0[0], fwd0[2]) || 1
  const rx = -fwd0[2] / hLen, rz = fwd0[0] / hLen
  const turnR = Math.max(220, Math.min(1400, radiusCells))
  const scale = speedCells * duration * 0.85
  return {
    duration,
    p0: [p0[0], p0[1], p0[2]],
    v0: [fwd0[0] * scale, fwd0[1] * scale, fwd0[2] * scale],
    p1: [p1[0], p1[1], p1[2]],
    v1: [fwd1[0] * scale, fwd1[1] * scale, fwd1[2] * scale],
    bulge: [rx * turnR, turnR * 0.14, rz * turnR],
    bankSign: 1,
  }
}

/** Evaluates a `PivotPlan` at normalized progress `u` in `[0, 1]`. */
export function samplePivot(plan: PivotPlan, u: number): ManeuverSample {
  const c = Math.max(0, Math.min(1, u))
  const evalAt = (t: number): Vec3 => {
    const t2 = t * t, t3 = t2 * t
    const h00 = 2 * t3 - 3 * t2 + 1
    const h10 = t3 - 2 * t2 + t
    const h01 = -2 * t3 + 3 * t2
    const h11 = t3 - t2
    const b = Math.sin(Math.PI * t) ** 2
    return [
      h00 * plan.p0[0] + h10 * plan.v0[0] + h01 * plan.p1[0] + h11 * plan.v1[0] + plan.bulge[0] * b,
      h00 * plan.p0[1] + h10 * plan.v0[1] + h01 * plan.p1[1] + h11 * plan.v1[1] + plan.bulge[1] * b,
      h00 * plan.p0[2] + h10 * plan.v0[2] + h01 * plan.p1[2] + h11 * plan.v1[2] + plan.bulge[2] * b,
    ]
  }
  const eps = 0.005
  const pos = evalAt(c)
  const ahead = evalAt(Math.min(1, c + eps))
  const behind = evalAt(Math.max(0, c - eps))
  const span = (Math.min(1, c + eps) - Math.max(0, c - eps)) * plan.duration
  const vel: Vec3 = [
    (ahead[0] - behind[0]) / Math.max(1e-4, span),
    (ahead[1] - behind[1]) / Math.max(1e-4, span),
    (ahead[2] - behind[2]) / Math.max(1e-4, span),
  ]
  const arc = Math.sin(Math.PI * c)
  return { pos, vel, extraBank: plan.bankSign * 0.92 * arc, scale: 1, waveBoost: 6 * arc }
}

/** Evaluates vertical offset, vertical speed, and wing-rock bank for the "Hill climbing" maneuver. */
export function sampleClimb(
  u: number,
  heightCells: number,
  duration: number,
): { offsetY: number; velY: number; extraBank: number; waveBoost: number } {
  const c = Math.max(0, Math.min(1, u))
  const heightAt = (t: number): number => {
    if (t < 0.4) return heightCells * smooth(t / 0.4)
    if (t < 0.58) return heightCells
    return heightCells * (1 - smooth((t - 0.58) / 0.42))
  }
  const eps = 0.004
  const offsetY = heightAt(c)
  const dy = heightAt(Math.min(1, c + eps)) - heightAt(Math.max(0, c - eps))
  const dt = (Math.min(1, c + eps) - Math.max(0, c - eps)) * duration
  const velY = dy / Math.max(1e-4, dt)
  // Playful wing-rock at the summit.
  const summit = c >= 0.38 && c <= 0.60 ? Math.sin(((c - 0.38) / 0.22) * Math.PI * 2) * Math.sin(((c - 0.38) / 0.22) * Math.PI) : 0
  return {
    offsetY,
    velY,
    extraBank: summit * 0.32,
    waveBoost: c < 0.4 ? 5 * Math.sin((c / 0.4) * Math.PI) : 0,
  }
}

/**
 * 3D arc-length breadcrumb trail behind a plane so its towline and banner cloth whip naturally
 * along climbs, U-turns, and skyscraper near-miss dives.
 */
export class FlightTrail {
  private readonly max: number
  private pts: { x: number; y: number; z: number; s: number }[] = []

  constructor(max = 180) {
    this.max = max
  }

  get length(): number {
    return this.pts.length
  }

  /** Pre-seeds the trail from oldest (furthest back) to newest (plane nose at dist=0). */
  seed(sampleBack: (dist: number) => Vec3, spanCells: number, steps = 48): void {
    this.pts = []
    let s = 0
    let prev: Vec3 | null = null
    for (let i = steps; i >= 0; i--) {
      const p = sampleBack((i / steps) * spanCells)
      if (prev) s += Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2])
      this.pts.push({ x: p[0], y: p[1], z: p[2], s })
      prev = p
    }
  }

  /** Appends a new plane position if it advanced meaningfully. */
  push(p: Vec3): void {
    const last = this.pts[this.pts.length - 1]
    if (!last) {
      this.pts.push({ x: p[0], y: p[1], z: p[2], s: 0 })
      return
    }
    const step = Math.hypot(p[0] - last.x, p[1] - last.y, p[2] - last.z)
    if (step < 1.5) return
    this.pts.push({ x: p[0], y: p[1], z: p[2], s: last.s + step })
    if (this.pts.length > this.max) this.pts.shift()
  }

  /** Returns the interpolated 3D position `dist` cells behind the latest breadcrumb. */
  back(dist: number): Vec3 {
    const n = this.pts.length
    if (!n) return [0, 0, 0]
    if (n === 1 || dist <= 0) {
      const p = this.pts[n - 1]
      return [p.x, p.y, p.z]
    }
    const target = this.pts[n - 1].s - dist
    if (target <= this.pts[0].s) {
      // Extrapolate smoothly past the oldest breadcrumb if the trail is shorter than `dist`.
      const a = this.pts[0], b = this.pts[1]
      const seg = Math.max(1e-4, b.s - a.s)
      const over = a.s - target
      return [
        a.x - ((b.x - a.x) / seg) * over,
        a.y - ((b.y - a.y) / seg) * over,
        a.z - ((b.z - a.z) / seg) * over,
      ]
    }
    let lo = 0, hi = n - 1
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (this.pts[mid].s <= target) lo = mid
      else hi = mid
    }
    const a = this.pts[lo], b = this.pts[hi]
    const f = (target - a.s) / Math.max(1e-6, b.s - a.s)
    return [
      a.x + (b.x - a.x) * f,
      a.y + (b.y - a.y) * f,
      a.z + (b.z - a.z) * f,
    ]
  }
}
