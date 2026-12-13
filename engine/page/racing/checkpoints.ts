// Checkpoint beacons: a tall column of light and smoke over each gate a racer may take next, high enough (BEACON.heightM
// above the street) to be seen over a San Francisco hill crest before the street itself, a fainter one over the gate
// after it, a ring on the road showing how wide the gate is, a chevron over the next gate pointing on to the one after,
// and a burst of light when a gate is taken.
//
// Two halves. The first is plain logic with no GPU (`beaconLooks`, `createFlares`, `buildBeaconMesh`): what to draw,
// in which colour, and the triangles for it, so a check can hold the heights, colours and directions without a
// browser. The second (`checkpointBeacons`) uploads those triangles and draws them over the marched scene the way
// page/tracks.ts draws skidmarks: depth-tested against the world without writing depth, so a hill hides the foot of a
// column and not the top, and with no GPU work when there is nothing to draw. Blending is additive: light and glowing
// smoke, never a dark shape.
//
// Gates are in world metres ([x, z], courses.ts); the drawing is in the renderer's 10 cm cells, relative to the eye.
import { DEPTH, shader, type Target } from '../../probe/gpu.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from '../march.ts'
import type { Gate, XZ } from './courses.ts'
import type { BeaconTargets, Race } from './race-core.ts'
import { createRenderPipelineAsync } from '../pipeline-registry.ts'

const CELLS_PER_M = 10

export const BEACON = {
  /** How far the column rises above the street (metres): over the crest of a block-long hill. */
  heightM: 52,
  /** A gate under a roof (a tunnel bore) gets a short column. */
  coveredHeightM: 4.5,
  /** The column's glow, side to side (metres); its bright core is about a seventh of it. */
  glowWidthM: 9,
  /** The core is never thinner than this many pixels, however far away: the column stays findable across the city. */
  minCorePixels: 2.5,
  /** Smoke around the light: wider and lower. */
  smokeWidthM: 22,
  smokeHeightShare: 0.62,
  /** Closer than this (metres) the column fades out, so a car is not driven through a wall of light. */
  fadeNearM: [8, 32] as const,
  chevronLiftM: 7,
  chevronSizeM: 4.5,
  /** The light of a taken gate: how long it lasts, and how far its ring spreads (metres). */
  burstMs: 700,
  burstRadiusM: 24,
  /** The burst's ring and column at their brightest. The racer who took the gate is inside the burst: at 1.5 and 2,
   * with no fade near the eye, the column filled the screen white through the night's bloom (#704, at the Broadway
   * Tunnel's portal). Under one, added light stays under the bloom's night threshold. */
  burstRingStrength: 0.4,
  burstColumnStrength: 0.8,
  /** How bright the gate after the next one is, against the next. */
  afterStrength: 0.32,
  /** Open races: the other gates a racer may take, against the nearest one. */
  otherOpenStrength: 0.7,
} as const

/** Linear RGB: the next gate is cyan, the finish amber, a burst nearly white. */
export const BEACON_CYAN: readonly [number, number, number] = [0.18, 0.86, 1.0]
export const BEACON_AMBER: readonly [number, number, number] = [1.0, 0.6, 0.1]
const BURST_WHITE: readonly [number, number, number] = [0.85, 0.97, 1.0]

export type BeaconRole = 'next' | 'after'

export interface BeaconLook {
  readonly gate: Gate
  readonly role: BeaconRole
  readonly colour: readonly [number, number, number]
  /** 0 to 1. */
  readonly strength: number
  readonly heightM: number
  /** Where the chevron over this gate points, as a unit [x, z]; null for no chevron. */
  readonly chevron: XZ | null
}

const unit = (from: XZ, to: XZ): XZ | null => {
  const dx = to[0] - from[0], dz = to[1] - from[1], len = Math.hypot(dx, dz)
  return len > 1e-6 ? [dx / len, dz / len] : null
}

/**
 * What the beacons show a racer: each gate it may take next (the nearest brightest in an open race), and fainter the
 * one after (ordered races, or the finish when one open gate is left). The finish is amber, the rest cyan. A chevron
 * over the next gate points on to the one after.
 */
export function beaconLooks(targets: BeaconTargets, finish: Gate, from?: XZ): BeaconLook[] {
  const looks: BeaconLook[] = []
  let nearest: Gate | null = null
  if (from && targets.next.length > 1) {
    let best = Infinity
    for (const g of targets.next) {
      const d = Math.hypot(g.at[0] - from[0], g.at[1] - from[1])
      if (d < best) { best = d; nearest = g }
    }
  }
  for (const g of targets.next) {
    const isFinish = g === finish && targets.finishNext
    looks.push({
      gate: g, role: 'next', colour: isFinish ? BEACON_AMBER : BEACON_CYAN,
      strength: nearest && g !== nearest ? BEACON.otherOpenStrength : 1,
      heightM: g.covered ? BEACON.coveredHeightM : BEACON.heightM,
      chevron: targets.after && targets.next.length === 1 ? unit(g.at, targets.after.at) : null,
    })
  }
  if (targets.after) {
    const g = targets.after
    looks.push({
      gate: g, role: 'after', colour: g === finish ? BEACON_AMBER : BEACON_CYAN, strength: BEACON.afterStrength,
      heightM: g.covered ? BEACON.coveredHeightM : BEACON.heightM, chevron: null,
    })
  }
  return looks
}

export interface Flare {
  readonly gate: Gate
  readonly colour: readonly [number, number, number]
  /** 0 when taken, 1 when gone. */
  readonly t: number
}

export interface Flares {
  /** A gate was taken at `atMs`, on the page's clock (the one `active` is asked with). Not the race's `clockMs`, which
   * stops at the finish: a finish burst timed on it would never fade. */
  burst(gate: Gate, atMs: number, colour?: readonly [number, number, number]): void
  /** The bursts still alight at `nowMs`; spent ones are dropped. */
  active(nowMs: number): readonly Flare[]
  clear(): void
}

/** The bursts of taken gates. At most `max` at once: the oldest goes first. */
export function createFlares(max = 6): Flares {
  const live: { gate: Gate; at: number; colour: readonly [number, number, number] }[] = []
  const out: Flare[] = []
  return {
    burst(gate, atMs, colour = BURST_WHITE) {
      if (live.length >= max) live.shift()
      live.push({ gate, at: atMs, colour })
    },
    active(nowMs) {
      out.length = 0
      for (let i = live.length - 1; i >= 0; i--) if (nowMs - live[i].at >= BEACON.burstMs) live.splice(i, 1)
      for (const f of live) out.push({ gate: f.gate, colour: f.colour, t: Math.max(0, (nowMs - f.at) / BEACON.burstMs) })
      return out
    },
    clear() { live.length = 0 },
  }
}

/**
 * Bursts the gates `racerId` takes (the finish amber), and puts them out when the race restarts or resets. `now` is
 * the page's clock, the one the flares are later asked with. Returns the unsubscribe.
 */
export function bindFlares(race: Pick<Race, 'on' | 'course'>, flares: Flares, racerId: string, now: () => number): () => void {
  const offs = [
    race.on('checkpoint', (e) => { if (e.racerId === racerId) flares.burst(e.gate, now(), e.gate === race.course.finish ? BEACON_AMBER : BURST_WHITE) }),
    race.on('reset', () => flares.clear()),
  ]
  return () => { for (const off of offs) off() }
}

/** What the fragment shader draws on a quad. */
export const KIND_COLUMN = 0
export const KIND_SMOKE = 1
export const KIND_RING = 2
export const KIND_CHEVRON = 3
export const KIND_BURST = 4
/** Volumetric translucent checkpoint light-gate energy curtain spanning the street width (#1567). */
export const KIND_GATE_CURTAIN = 5
/** Twin glowing side portal pylons framing a volumetric checkpoint light gate (#1567). */
export const KIND_GATE_PYLON = 6

/** Floats a vertex: x, y, z (cells from the eye), u, v, r, g, b, a, kind. */
export const VERTEX_FLOATS = 10
/** Quads drawn at most: seven a gate (light, smoke, ring, chevron, volumetric curtain, twin pylons) for eight gates, and two a burst for six. */
export const MAX_QUADS = 96

/** Street height (metres) under [x, z] metres, or null where the world is not there yet. */
export type GroundAt = (xM: number, zM: number) => number | null

export interface MeshView {
  /** The eye, in 10 cm cells (View.eye). */
  readonly eye: readonly [number, number, number]
  /** Radians a pixel spans vertically: 2 tan(fov / 2) / height in pixels. */
  readonly pixelAngle: number
}

/**
 * Writes the beacons' triangles into `out` (VERTEX_FLOATS a vertex, six vertices a quad) and returns how many
 * vertices. A gate whose ground is not known yet is skipped this frame rather than drawn floating; a gate with floorM
 * stands on it.
 */
export function buildBeaconMesh(out: Float32Array, looks: readonly BeaconLook[], flares: readonly Flare[], view: MeshView, ground: GroundAt): number {
  let quads = 0
  const maxQuads = Math.min(MAX_QUADS, Math.floor(out.length / (6 * VERTEX_FLOATS)))
  const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
  const exM = ex / CELLS_PER_M, ezM = ez / CELLS_PER_M
  // A quad from its centre (metres) and two half-axes (metres): corners c - a - b, c + a - b, c + a + b, c - a + b,
  // with u running along a and v along b, each from -1 to 1.
  const quad = (cx: number, cy: number, cz: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, rgb: readonly [number, number, number], alpha: number, kind: number) => {
    if (quads >= maxQuads || alpha <= 0.002) return
    const o = quads * 6 * VERTEX_FLOATS
    const corner = (slot: number, su: number, sv: number) => {
      const k = o + slot * VERTEX_FLOATS
      out[k] = (cx + ax * su + bx * sv) * CELLS_PER_M - ex
      out[k + 1] = (cy + ay * su + by * sv) * CELLS_PER_M - ey
      out[k + 2] = (cz + az * su + bz * sv) * CELLS_PER_M - ez
      out[k + 3] = su; out[k + 4] = sv
      out[k + 5] = rgb[0]; out[k + 6] = rgb[1]; out[k + 7] = rgb[2]; out[k + 8] = alpha
      out[k + 9] = kind
    }
    corner(0, -1, -1); corner(1, 1, -1); corner(2, 1, 1)
    corner(3, -1, -1); corner(4, 1, 1); corner(5, -1, 1)
    quads++
  }
  const baseOf = (g: Gate) => g.floorM ?? ground(g.at[0], g.at[1])
  // A column turned about its own upright axis to face the eye.
  const column = (g: Gate, base: number, heightM: number, widthM: number, rgb: readonly [number, number, number], alpha: number, kind: number) => {
    const dx = exM - g.at[0], dz = ezM - g.at[1], d = Math.hypot(dx, dz)
    const sx = d > 1e-3 ? -dz / d : 1, sz = d > 1e-3 ? dx / d : 0
    const half = widthM / 2
    quad(g.at[0], base + heightM / 2, g.at[1], sx * half, 0, sz * half, 0, heightM / 2, 0, rgb, alpha, kind)
  }
  for (const look of looks) {
    const g = look.gate
    const base = baseOf(g)
    if (base === null || !Number.isFinite(base)) continue
    const d = Math.hypot(exM - g.at[0], ezM - g.at[1], ey / CELLS_PER_M - base)
    const near = smoothstep(BEACON.fadeNearM[0], BEACON.fadeNearM[1], d)
    // The core is a seventh of the glow: keep it `minCorePixels` wide on screen at any distance.
    const width = Math.max(BEACON.glowWidthM, d * view.pixelAngle * BEACON.minCorePixels * 7)
    const covered = Boolean(g.covered)
    column(g, base, look.heightM, covered ? Math.min(width, BEACON.glowWidthM * 0.6) : width, look.colour, look.strength * (covered ? 1 : near), KIND_COLUMN)
    if (!covered) column(g, base, look.heightM * BEACON.smokeHeightShare, Math.max(BEACON.smokeWidthM, width * 1.6), look.colour, look.strength * near * 0.8, KIND_SMOKE)
    quad(g.at[0], base + 0.3, g.at[1], g.radiusM, 0, 0, 0, 0, g.radiusM, look.colour, look.strength * (look.role === 'next' ? 0.9 : 0.5), KIND_RING)
    // Volumetric translucent checkpoint light gate (#1567): oriented across the street width with twin glowing side
    // pylons and a soft volumetric energy curtain + scrolling directional chevrons, fading smoothly as the car passes through.
    const gateHeightM = covered ? Math.min(4.2, look.heightM) : 9.5
    let gateSideX = 1, gateSideZ = 0
    if (look.chevron) {
      gateSideX = -look.chevron[1]
      gateSideZ = look.chevron[0]
    } else {
      const dx = exM - g.at[0], dz = ezM - g.at[1], dl = Math.hypot(dx, dz)
      if (dl > 1e-3) { gateSideX = -dz / dl; gateSideZ = dx / dl }
    }
    const gateHalfW = Math.max(4.5, Math.min(14, g.radiusM * 0.88))
    const gateAlpha = look.strength * (look.role === 'next' ? 0.85 : 0.38) * smoothstep(3.5, 16, d)
    if (gateAlpha > 0.01) {
      quad(
        g.at[0], base + gateHeightM * 0.5, g.at[1],
        gateSideX * gateHalfW, 0, gateSideZ * gateHalfW,
        0, gateHeightM * 0.5, 0,
        look.colour, gateAlpha, KIND_GATE_CURTAIN,
      )
      const pylonHalfW = 1.15
      for (let sideSign = -1; sideSign <= 1; sideSign += 2) {
        const px = g.at[0] + gateSideX * gateHalfW * sideSign
        const pz = g.at[1] + gateSideZ * gateHalfW * sideSign
        const pdx = exM - px, pdz = ezM - pz, pd = Math.hypot(pdx, pdz)
        const psx = pd > 1e-3 ? -pdz / pd : gateSideX
        const psz = pd > 1e-3 ? pdx / pd : gateSideZ
        quad(
          px, base + gateHeightM * 0.55, pz,
          psx * pylonHalfW, 0, psz * pylonHalfW,
          0, gateHeightM * 0.55, 0,
          look.colour, look.strength * (look.role === 'next' ? 0.95 : 0.48), KIND_GATE_PYLON,
        )
      }
    }
    if (look.chevron) {
      // Turned about the way it points to face the eye, so it reads as an arrow from anywhere but dead behind it.
      const [fx, fz] = look.chevron
      const cy = base + (covered ? Math.min(BEACON.chevronLiftM, look.heightM * 0.6) : BEACON.chevronLiftM)
      const tx = exM - g.at[0], ty = ey / CELLS_PER_M - cy, tz = ezM - g.at[1]
      const along = tx * fx + tz * fz
      let nx = tx - fx * along, ny = ty, nz = tz - fz * along
      const nl = Math.hypot(nx, ny, nz)
      if (nl > 1e-3) {
        nx /= nl; ny /= nl; nz /= nl
        // side = n x f, with f = (fx, 0, fz)
        const sx = ny * fz, sy = nz * fx - nx * fz, sz = -ny * fx
        const s = BEACON.chevronSizeM / 2, sl = Math.hypot(sx, sy, sz) || 1
        quad(g.at[0], cy, g.at[1], (sx / sl) * s, (sy / sl) * s, (sz / sl) * s, fx * s, 0, fz * s, look.colour, look.strength * 0.85, KIND_CHEVRON)
      }
    }
  }
  for (const f of flares) {
    const g = f.gate
    const base = baseOf(g)
    if (base === null || !Number.isFinite(base)) continue
    const fade = (1 - f.t) * (1 - f.t)
    const r = g.radiusM * 0.6 + (BEACON.burstRadiusM - g.radiusM * 0.6) * Math.sqrt(f.t)
    quad(g.at[0], base + 1, g.at[1], r, 0, 0, 0, 0, r, f.colour, fade * BEACON.burstRingStrength, KIND_BURST)
    // The column fades near the eye as a standing one does, and thins as it goes rather than widening into a wall.
    const d = Math.hypot(exM - g.at[0], ezM - g.at[1], ey / CELLS_PER_M - base)
    const near = smoothstep(BEACON.fadeNearM[0], BEACON.fadeNearM[1], d)
    const height = g.covered ? BEACON.coveredHeightM * 1.4 : BEACON.heightM * (0.7 + 0.5 * f.t)
    column(g, base, height, BEACON.glowWidthM * (1 - 0.4 * f.t), f.colour, fade * BEACON.burstColumnStrength * near, KIND_COLUMN)
  }
  return quads * 6
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

// ── Drawing ──

export const BEACON_CODE = /* wgsl */ `
struct U { right: vec3f, tanHalf: f32, up: vec3f, aspect: f32, forward: vec3f, time: f32, ndcJitter: vec2f, pad: vec2f }
@group(0) @binding(0) var<uniform> u: U;
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) col: vec4f, @location(2) kind: f32 }
const NEAR = 1.0;
const FAR = 100000.0;
@vertex fn vs(@location(0) at: vec3f, @location(1) uv: vec2f, @location(2) col: vec4f, @location(3) kind: f32) -> Out {
  let d = dot(at, u.forward);
  let clip = vec4f(dot(at, u.right) / (u.tanHalf * u.aspect), dot(at, u.up) / u.tanHalf, NEAR, d);
  var out: Out;
  out.pos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  out.uv = uv;
  out.col = col;
  out.kind = kind;
  return out;
}
fn evalFs(in: Out) -> vec4f {
  let k = u32(in.kind + 0.5);
  let x = in.uv.x;
  let h = in.uv.y * 0.5 + 0.5;
  var a = 0.0;
  var rgb = pow(max(in.col.rgb, vec3f(0.0)), vec3f(2.2));
  if (k == 0u) {
    // Light: a white-hot core in a coloured glow, nearly as bright at the top as at the street (the top is what shows
    // over a hill), fading out over the last fifth, pulsing upward. Softens gently in the lower archway opening so
    // the volumetric checkpoint portal reads clearly without an overbright center cross (#1567).
    let core = exp(-x * x * 50.0);
    let glow = exp(-x * x * 5.0) * 0.4;
    let fall = (1.0 - 0.3 * h) * (1.0 - smoothstep(0.8, 1.0, h)) * smoothstep(0.0, 0.03, h);
    // Keep the lower portal archway clear and soften the upper beam so the volumetric gate arch reads cleanly (#1567).
    let portalClear = smoothstep(0.22, 0.34, h) * 0.42;
    let pulse = 0.82 + 0.18 * sin(u.time * 4.0 - h * 14.0);
    a = (core * 1.35 + glow) * fall * portalClear * pulse;
    rgb = mix(rgb, vec3f(1.0), core * 0.55);
  } else if (k == 1u) {
    // Smoke: two rising bands of wisps, lit by the colour.
    let n1 = sin(h * 11.0 - u.time * 1.3 + x * 3.0) * 0.5 + 0.5;
    let n2 = sin(h * 23.0 - u.time * 2.1 - x * 5.0) * 0.5 + 0.5;
    a = exp(-x * x * 3.0) * (0.3 + 0.7 * n1 * n2) * (1.0 - h) * smoothstep(0.0, 0.12, h) * 0.3;
  } else if (k == 2u) {
    // The gate's edge on the road, and a faint floor inside it.
    let r = length(in.uv);
    a = (exp(-pow((r - 0.93) * 16.0, 2.0)) + 0.06 * (1.0 - step(0.93, r))) * (1.0 - step(1.0, r));
  } else if (k == 3u) {
    // Two chevrons pointing along +v.
    let ax = abs(x);
    let d1 = abs(in.uv.y + ax * 0.9 - 0.55);
    let d2 = abs(in.uv.y + ax * 0.9 + 0.15);
    let band = max(smoothstep(0.2, 0.1, d1), smoothstep(0.2, 0.1, d2) * 0.6);
    a = band * (1.0 - smoothstep(0.75, 0.95, ax)) * 1.4;
  } else if (k == 4u) {
    // A ring of light spreading from a taken gate.
    let r = length(in.uv);
    a = exp(-pow((r - 0.86) * 9.0, 2.0)) * (1.0 - step(1.0, r));
  } else if (k == 5u) {
    // Volumetric translucent checkpoint light-gate energy curtain (#1567):
    // Fresnel-bright side rails + arched header light bar + upward-scrolling volumetric scan bands & chevron veil.
    let ax = abs(x);
    let edgeGlow = exp(-pow((ax - 0.94) / 0.08, 2.0)) * 1.15;
    let topArch = exp(-pow((h - 0.92) / 0.065, 2.0)) * (1.0 - smoothstep(0.88, 1.0, ax)) * 1.35;
    let scanWave = 0.5 + 0.5 * sin(h * 18.0 - u.time * 5.2 + ax * 4.5);
    let chevField = 0.5 + 0.5 * sin((h * 4.5 + ax * 2.2 - u.time * 1.8) * 6.2831853);
    let veil = (0.12 + 0.14 * scanWave + 0.12 * pow(chevField, 3.0)) * (1.0 - smoothstep(0.86, 1.0, ax));
    let groundSoft = smoothstep(0.0, 0.09, h) * (1.0 - smoothstep(0.95, 1.0, h));
    a = (edgeGlow + topArch + veil) * groundSoft;
    rgb = mix(rgb, vec3f(1.0), clamp(topArch * 0.45 + edgeGlow * 0.35, 0.0, 0.65));
  } else {
    // Twin glowing portal pylons framing the volumetric checkpoint light gate (#1567).
    let core = exp(-x * x * 18.0);
    let halo = exp(-x * x * 3.8) * 0.45;
    let bands = 0.78 + 0.22 * sin(h * 26.0 - u.time * 7.5);
    let fall = smoothstep(0.0, 0.05, h) * (1.0 - smoothstep(0.82, 1.0, h));
    a = (core * 1.55 + halo) * bands * fall;
    rgb = mix(rgb, vec3f(1.0), core * 0.52);
  }
  a = a * in.col.a;
  if (a < 0.002) { discard; }
  return vec4f(rgb * a, a);
}
struct VelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
@fragment fn fs(in: Out) -> @location(0) vec4f {
  return evalFs(in);
}
@fragment fn fs_vel(in: Out) -> VelOut {
  return VelOut(evalFs(in), vec2f(0.0));
}
`

export interface CheckpointBeacons {
  /** Builds and uploads this frame's beacons; true when there is something to draw. `timeS` drives the pulse. */
  prepare(to: Target, view: View, looks: readonly BeaconLook[], flares: readonly Flare[], ground: GroundAt, timeS: number, temporal?: OverlayTemporal): boolean
  /** Records the prepared beacons into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Prepares and draws in a pass of its own (or `sharedPass`). */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, looks: readonly BeaconLook[], flares: readonly Flare[], ground: GroundAt, timeS: number, sharedPass?: GPURenderPassEncoder): void
  /** Destroys GPU uniform and vertex buffers owned by the checkpoint beacon pass (#1613). */
  destroy(): void
}

export async function checkpointBeacons(device: GPUDevice, format: GPUTextureFormat): Promise<CheckpointBeacons> {
  const mod = await shader(device, 'race-beacons', BEACON_CODE)
  const attrs: GPUVertexAttribute[] = [
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 1, offset: 12, format: 'float32x2' },
    { shaderLocation: 2, offset: 20, format: 'float32x4' },
    { shaderLocation: 3, offset: 36, format: 'float32' },
  ]
  const bgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} }] })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] })
  const vertex: GPUVertexState = { module: mod, entryPoint: 'vs', buffers: [{ arrayStride: VERTEX_FLOATS * 4, attributes: attrs }] }
  // Added light: colour adds to what is there; the scene's alpha is left alone.
  const colour: GPUColorTargetState = { format, blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }
  const depthStencil: GPUDepthStencilState = { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' }
  const [pipe, pipeVel] = await Promise.all([
    createRenderPipelineAsync(device, { label: 'race-beacons', layout, vertex, fragment: { module: mod, entryPoint: 'fs', targets: [colour] }, primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, { label: 'race-beacons-vel', layout, vertex, fragment: { module: mod, entryPoint: 'fs_vel', targets: [colour, { format: VELOCITY_FORMAT, writeMask: 0 }] }, primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil }, { warmPhase: 'first5m' }),
  ])
  const uniforms = device.createBuffer({ label: 'race-beacons-u', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const vertices = device.createBuffer({ label: 'race-beacons-v', size: MAX_QUADS * 6 * VERTEX_FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const bind = device.createBindGroup({ layout: bgl, entries: [{ binding: 0, resource: { buffer: uniforms } }] })
  const data = new Float32Array(MAX_QUADS * 6 * VERTEX_FLOATS)
  const uData = new Float32Array(16)
  let prepared = 0
  let writeVel = false

  const self: CheckpointBeacons = {
    prepare(to, view, looks, flares, ground, timeS, temporal) {
      writeVel = Boolean(temporal?.writeVelocity)
      prepared = buildBeaconMesh(data, looks, flares, { eye: view.eye, pixelAngle: (2 * view.tanHalf) / Math.max(1, to.size[1]) }, ground)
      if (!prepared) return false
      uData[0] = view.right[0]; uData[1] = view.right[1]; uData[2] = view.right[2]; uData[3] = view.tanHalf
      uData[4] = view.up[0]; uData[5] = view.up[1]; uData[6] = view.up[2]; uData[7] = to.size[0] / to.size[1]
      uData[8] = view.forward[0]; uData[9] = view.forward[1]; uData[10] = view.forward[2]; uData[11] = timeS % 3600
      uData[12] = temporal?.ndcJitter[0] ?? 0; uData[13] = temporal?.ndcJitter[1] ?? 0; uData[14] = 0; uData[15] = 0
      device.queue.writeBuffer(uniforms, 0, uData)
      device.queue.writeBuffer(vertices, 0, data, 0, prepared * VERTEX_FLOATS)
      return true
    },
    record(pass) {
      if (!prepared) return
      pass.setPipeline(writeVel ? pipeVel : pipe)
      pass.setBindGroup(0, bind)
      pass.setVertexBuffer(0, vertices)
      pass.draw(prepared)
    },
    draw(encoder, to, view, looks, flares, ground, timeS, sharedPass) {
      if (!self.prepare(to, view, looks, flares, ground, timeS)) return
      if (sharedPass) { self.record(sharedPass); return }
      const pass = encoder.beginRenderPass({ label: 'racing-checkpoints', colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }], depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' } })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      self.record(pass)
      pass.end()
    },
    destroy() {
      uniforms.destroy()
      vertices.destroy()
    },
  }
  return self
}
