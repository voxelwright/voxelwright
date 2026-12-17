// Time (#226, after Small Magic's time.js, MIT). The key pressed, everything stops where it is: pieces in the air,
// fire, smoke. Whoever pressed it alone goes on walking, through it. Held, time is wound back: what fell flies up
// and sets itself where it was, smoke goes back down. Let go, it stands
// still again at that moment; pressed once more, time is let go from there.
//
// How: while time runs, what changes is written down thirty times a second, each entry holding what it changed
// from and to (the pieces that moved, and how many edits the world had). Nothing is written while nothing happens,
// so winding back goes straight from one thing happening to the one before it. Winding back undoes entries from
// the last; when time is let go each piece is handed back where it then is, going and turning as it was
// (`onResumePose`, for the mover's `pose` ask).
//
// What it cannot do: a piece that broke, or came to rest and is cells again, is not made again by winding back past
// that. Each piece is wound back as far as it has been a piece. Cells cut or built since are the caller's to undo
// (`onUndoEdits`); the page does not yet keep what an edit replaced, so it leaves that unset and they stay.
//
// Seen: the colour drains to a cold silver, out from the middle of the view as a wave (gold while it winds back),
// fire keeps its own, and motes hang in the stopped air. The grading is the last pass's (`postFx`, glow.ts).
import { shader, type Gpu, type Target, NEAR, FAR } from '../probe/gpu.ts'
import { DEVICE } from './bay.ts'
import type { PostFx } from './glow.ts'
import type { View } from './march.ts'
import { releaseBuffer } from './wasm.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'

type V3 = [number, number, number]

/** Cells in a metre. */
const M = 10
/** Entries a second while things are happening. */
const RATE = 30
/** Bytes of rewind history kept per device tier; the oldest goes first (#544: 4 MB on phone, 64 MB elsewhere). */
export const rewindBudgetBytes = (device: string = DEVICE): number => (device === 'phone' ? 4e6 : 64e6)
const releaseEntry = (e: { ids: Int32Array; a: Float64Array; b: Float64Array }) => {
  releaseBuffer(e.ids.buffer)
  releaseBuffer(e.a.buffer)
  releaseBuffer(e.b.buffer)
}
/** How far a piece must have moved (cells) or turned (in its quaternion) since it was last written down to be written again. */
const MOVED = 4e-4 * M, TURNED = 4e-4
/** Wall seconds taken to glide across a quiet stretch before the last recorded entry when rewinding, so billows/puffs wind back smoothly instead of popping. */
const SKIP_SECS = 0.2
/** Motes that hang in the stopped air. */
const MOTES = 900

/** Maximum simultaneous localized spatial TimeBubble spheres exported to GPU shaders. */
export const MAX_TIME_BUBBLES = 8
/** Uniform buffer byte size for `TimeBubbleUniforms` (16-byte header + 8 * 48-byte bubbles = 400 bytes). */
export const TIME_BUBBLE_UNIFORM_BYTES = 16 + MAX_TIME_BUBBLES * 48

/** Default deterministic recording window for `TimeClone` (seconds). */
export const TIME_CLONE_DURATION = 10
/** Deterministic fixed tick rate for `TimeClone` recording & replay (Hz). */
export const TIME_CLONE_HZ = 60
/** Fixed ring capacity for a 10-second `TimeClone` clip (600 ticks). */
export const TIME_CLONE_CAPACITY = TIME_CLONE_DURATION * TIME_CLONE_HZ

/** Held-button bitmask constants for `TimeCloneInput.buttons`. */
export const TIME_CLONE_BUTTONS = {
  JUMP: 1 << 0,
  SPRINT: 1 << 1,
  CROUCH: 1 << 2,
  INTERACT: 1 << 3,
  PRIMARY: 1 << 4,
  SECONDARY: 1 << 5,
  BOOST: 1 << 6,
  HANDBRAKE: 1 << 7,
} as const

export type TimeBubbleMode = 'slow' | 'freeze' | 'rewind'

export interface TimeBubbleInput {
  /** Optional stable id to update an existing bubble in place. */
  id?: number
  mode: TimeBubbleMode
  /** World-space center in finest cells (stored in f64 on CPU for SF precision). */
  center: readonly [number, number, number]
  /** Bubble radius in finest world cells (> 0). */
  radius: number
  /** Effect strength in `[0, 1]` (default `1.0`). */
  strength?: number
  /** Target minimum time scale for `'slow'` at full strength (default `0.15`). */
  slowScale?: number
  /** Target negative rewind rate magnitude for `'rewind'` at full strength (default `1.5`). */
  rewindRate?: number
  /** Soft edge shell feather as a fraction of radius in `[0.02, 0.5]` (default `0.18`). */
  feather?: number
  /** Trailing temporal ghost echo intensity in `[0, 1]` for `velocityView` pass (default `0.85`). */
  ghostStrength?: number
  /** Lifetime in wall seconds (`Infinity` until removed). */
  ttl?: number
}

export interface TimeBubbleState {
  readonly id: number
  readonly mode: TimeBubbleMode
  readonly center: readonly [number, number, number]
  readonly radius: number
  readonly strength: number
  readonly timeScale: number
  readonly feather: number
  readonly ghostStrength: number
  readonly age: number
  readonly ttl: number
}

export interface TimeBubbleSample {
  /** Signed local time scale (`1` outside all bubbles, `(0, 1)` slow, `0` freeze, `< 0` rewind). */
  timeScale: number
  /** Smooth radial bubble influence in `[0, 1]`. */
  influence: number
  /** Dominant bubble mode at the queried position, or null if outside all bubbles. */
  mode: TimeBubbleMode | null
  /** Trailing temporal ghost intensity in `[0, 1]`. */
  ghostWeight: number
  /** Dominant bubble id (`0` if outside all bubbles). */
  bubbleId: number
}

export interface TimeBubbleManager {
  readonly count: number
  spawn(input: TimeBubbleInput): number
  update(id: number, patch: Partial<Omit<TimeBubbleInput, 'id'>>): boolean
  remove(id: number): boolean
  clear(): void
  list(): TimeBubbleState[]
  step(realDt: number): void
  /** Evaluates the signed local time scale at world position `pos` (cells). */
  timeScaleAt(pos: readonly [number, number, number]): number
  /** Full bubble field sample at world position `pos` (cells). */
  sampleAt(pos: readonly [number, number, number]): TimeBubbleSample
  /** Packs eye-relative bubble centers in f64 into a GPU uniform buffer layout (`TIME_BUBBLE_UNIFORM_BYTES`). */
  packUniforms(
    view: View,
    realT: number,
    globalRewind?: number,
    out?: Float32Array<ArrayBuffer>,
  ): Float32Array<ArrayBuffer>
}

export interface TimeBubbleDrawOptions {
  /** Scene motion-vector texture (`march.velocityView`, `rg16float`) for inside-bubble trailing ghosts. */
  velocityView?: GPUTextureView | null
  /** Copy/snapshot of linear HDR scene colour (`rgba16float` / `rg11b10ufloat`) to sample velocity echoes from. */
  colorView?: GPUTextureView | null
  /** Active viewport `[width, height]` inside a larger grow-only render target. */
  viewportSize?: readonly [number, number]
}

export type TimeCloneState = 'idle' | 'recording' | 'ready' | 'playing' | 'paused'

export type TimeCloneActionKind =
  | 'interact'
  | 'use'
  | 'fire'
  | 'throw'
  | 'jump'
  | 'horn'
  | 'switch'
  | 'crouch'
  | 'sprint'
  | 'custom'

export interface TimeCloneAction {
  kind: TimeCloneActionKind
  tag?: string
  target?: readonly [number, number, number]
  value?: number
}

export interface TimeCloneInput {
  moveX: number
  moveY: number
  rise: number
  yaw: number
  pitch: number
  /** Held-button bitmask (see `TIME_CLONE_BUTTONS`). */
  buttons: number
  /** Optional vehicle id if driving (`-1` or omitted when on foot). */
  vehicleId?: number
}

export interface TimeClonePose {
  pos: readonly [number, number, number]
  vel?: readonly [number, number, number]
  rot?: readonly [number, number, number, number]
  yaw?: number
  pitch?: number
}

export interface TimeCloneFrame {
  tick: number
  time: number
  pos: readonly [number, number, number]
  vel: readonly [number, number, number]
  rot: readonly [number, number, number, number]
  yaw: number
  pitch: number
  input: TimeCloneInput
  actions: readonly TimeCloneAction[]
}

export interface TimeCloneClip {
  version: 1
  seed: number
  sampleRate: number
  maxDuration: number
  duration: number
  frames: readonly TimeCloneFrame[]
}

export interface TimeClonePlaybackSample {
  active: boolean
  state: TimeCloneState
  time: number
  duration: number
  progress: number
  tick: number
  pos: readonly [number, number, number]
  vel: readonly [number, number, number]
  rot: readonly [number, number, number, number]
  yaw: number
  pitch: number
  input: TimeCloneInput
  firedActions: readonly TimeCloneAction[]
  looped: boolean
  finished: boolean
}

export interface TimeCloneOptions {
  maxDuration?: number
  sampleRate?: number
  loop?: boolean
  onAction?(action: TimeCloneAction, sample: TimeClonePlaybackSample): void
}

export interface TimeCloneRecorder {
  readonly state: TimeCloneState
  readonly duration: number
  readonly maxDuration: number
  readonly sampleRate: number
  readonly frameCount: number
  readonly playhead: number
  readonly seed: number
  /** Resets the 10-second ring buffer and begins deterministic recording. */
  startRecording(seed?: number): void
  /** Records current pose, inputs, and discrete actions into fixed-rate ticks; returns ticks committed. */
  recordSample(
    dt: number,
    pose: TimeClonePose,
    input: TimeCloneInput,
    actions?: readonly TimeCloneAction[],
  ): number
  /** Finalizes the rolling ring buffer into a chronological clip and returns duration in seconds. */
  stopRecording(): number
  /** Begins ghost playback from `startTime` (default `0`). Returns false if no frames are recorded. */
  startPlayback(options?: { loop?: boolean; startTime?: number; rate?: number }): boolean
  pausePlayback(): void
  resumePlayback(): void
  stopPlayback(): void
  /**
   * Advances ghost playback deterministically by `dt * localTimeScale` (supports TimeBubble slow/freeze/rewind!),
   * emitting every edge-triggered action crossed on this step.
   */
  stepPlayback(dt: number, localTimeScale?: number): TimeClonePlaybackSample
  /** Pure deterministic pose/input query at any timestamp `timeSec` in `[0, duration]`. */
  sampleAt(timeSec: number): TimeClonePlaybackSample
  exportClip(): TimeCloneClip
  importClip(clip: TimeCloneClip): void
  clear(): void
}

export type RewindState = 'live' | 'frozen' | 'rewinding'
/** A loose piece as the page keeps it: its middle of mass (cells) and its turn (a quaternion: x, y, z, w). */
export interface Piece { id: number; pos: readonly [number, number, number]; rot: readonly [number, number, number, number] }
export interface RewindStep {
  state: RewindState
  /** How fast the world's own time runs: 1, or not at all while it is stopped or wound back (for `tempo.rate`). */
  rate: number
  /** How fast it is being wound back, in seconds of the world a second (0 when it is not). */
  rewinding: number
  /** How much of the world's time was gone back over this frame, in seconds (stretches in which nothing happened are skipped). */
  went: number
  /** How much of what is written down is still ahead of where time now stands (1: none wound back; 0: all of it). */
  left: number
}
export interface RewindOptions {
  /** The land's top at a column (cells), for where the motes hang; without it they hang about the eye's own height. */
  ground?(x: number, z: number): number
  /** What is to be heard: 'stop' time stopped, 'back' winding back begun, 'still' stopped again, 'go' let go (sound/world.ts `rewind`). */
  onCue?(what: 'stop' | 'back' | 'still' | 'go'): void
}
export interface Rewind {
  readonly state: RewindState
  /** The world's own clock (s): it runs with the world, stands while time is stopped and runs down while it is wound back. What has no state of its own (a billow's age) is read against it. */
  readonly clock: number
  /** After the world has moved on by `dt` of its own time: what changed is written down. `pieces` is every loose piece now; `edits` is how many edits the world has had (the mark that is gone back to). */
  record(dt: number, pieces: Iterable<Piece>, edits: number): void
  /** The key, each frame, by the wall's clock, before the world is drawn: a tap stops time, holding winds it back, a tap again lets it go. */
  step(realDt: number, keyDown: boolean, view?: View): RewindStep
  /** The motes, drawn into the picture (before the last pass). */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, realT: number): void
  /** Fills time's own part of what the last pass is told (glow.ts): every frame, so that it also goes out. */
  postFx(out: PostFx): void
  /** Time is let go at once (another world, the key's owner gone). */
  end(): void
  /** What has been written down is thrown away, and nothing is written for a moment: the world was put back as it first was. */
  forget(secs?: number): void
  /** While it is wound back: where a piece is now to be shown. */
  onPose: ((id: number, pos: Readonly<V3>, rot: readonly [number, number, number, number]) => void) | null
  /** Time let go after it was wound back: each piece that was moved, where it is, and how it was going (cells a second) and turning (radians a second) then. */
  onResumePose: ((id: number, pos: Readonly<V3>, rot: readonly [number, number, number, number], vel: Readonly<V3>, spin: Readonly<V3>) => void) | null
  /** Wound back past an edit: the world is to be put back to when it had had only so many. */
  onUndoEdits: ((count: number) => void) | null
  /** How much is written down. */
  stats: { entries: number; bytes: number }
  /** Localized spatial TimeBubble sphere manager (`slow`, `freeze`, `rewind`). */
  readonly bubbles: TimeBubbleManager
  /** GPU uniform buffer holding eye-relative `TimeBubbleUniforms` for `velocityView` temporal ghost passes. */
  readonly bubbleUniforms: GPUBuffer
  /** Deterministic 10-second input/pose/action ring recorder & playback ghost for solo two-person stunts. */
  readonly timeClone: TimeCloneRecorder
  /** Spawns or updates a localized spatial TimeBubble sphere; returns its bubble id. */
  spawnBubble(input: TimeBubbleInput): number
  /** Removes one localized TimeBubble by id. */
  destroy?(): void
  removeBubble(id: number): boolean
  /** Clears all localized TimeBubbles. */
  clearBubbles(): void
  /** Evaluates the localized spatial time scale at world position `pos` (cells). */
  timeScaleAt(pos: readonly [number, number, number]): number
  /** Packs eye-relative TimeBubble spheres in f64 and uploads `bubbleUniforms`. */
  syncBubbles(view: View, realT: number): GPUBuffer
  /** Renders spatial TimeBubble Fresnel shells and optional `velocityView`-driven trailing temporal ghosts strictly on inside-bubble objects. */
  drawBubbles(
    encoder: GPUCommandEncoder,
    to: Target,
    view: View,
    realT: number,
    options?: TimeBubbleDrawOptions,
  ): void
}

/**
 * Reusable WGSL snippet for evaluating localized spatial `TimeBubble` spheres and rendering
 * `velocityView`-driven trailing temporal ghosts strictly on objects inside active bubbles (#601).
 * Expects `timeBubbles: TimeBubbleUniforms` in scope.
 */
export const TIME_BUBBLE_WGSL = /* wgsl */ `
struct TimeBubbleGpu {
  // xyz: eye-relative world center (cells, f64-subtracted on CPU); w: radius (cells)
  centerRadius: vec4f,
  // x: mode (0=slow, 1=freeze, 2=rewind); y: strength (0..1); z: timeScale (signed); w: feather (0.02..0.5)
  params: vec4f,
  // x: ghostStrength (0..1); y: age (s); z: rimGlow (0..1); w: invRadiusSq (1 / r^2)
  visual: vec4f,
}

struct TimeBubbleUniforms {
  // x: active count (f32); y: realTime (s); z: globalRewind (0..1); w: pad
  info: vec4f,
  items: array<TimeBubbleGpu, ${MAX_TIME_BUBBLES}>,
}

struct TimeBubbleEval {
  timeScale: f32,
  influence: f32,
  mode: u32,
  ghostWeight: f32,
  rim: f32,
  tint: vec3f,
}

fn timeBubbleTint(mode: u32) -> vec3f {
  var c = vec3f(0.32, 0.78, 1.0);
  if (mode == 1u) {
    c = vec3f(0.68, 0.80, 1.0);
  } else if (mode == 2u) {
    c = vec3f(1.0, 0.72, 0.24);
  }
  return c;
}

// Evaluates localized TimeBubbles at an eye-relative world position (cells).
fn evalTimeBubbles(relPos: vec3f) -> TimeBubbleEval {
  var outScale = 1.0;
  var bestInfl = 0.0;
  var bestDev = 0.0;
  var bestMode = 0u;
  var bestGhost = 0.0;
  var maxRim = 0.0;
  var tint = vec3f(0.0);

  let count = min(u32(max(timeBubbles.info.x, 0.0)), ${MAX_TIME_BUBBLES}u);
  for (var i = 0u; i < count; i++) {
    let b = timeBubbles.items[i];
    let dVec = relPos - b.centerRadius.xyz;
    let distSq = dot(dVec, dVec);
    let r = max(b.centerRadius.w, 1.0);
    let uDist = sqrt(distSq) / r;
    if (uDist >= 1.06) {
      continue;
    }
    let feather = clamp(b.params.w, 0.02, 0.5);
    let infl = (1.0 - smoothstep(1.0 - feather, 1.0, uDist)) * clamp(b.params.y, 0.0, 1.0);
    let shellRim = smoothstep(1.0 - feather * 1.4, 0.98, uDist) * (1.0 - smoothstep(0.98, 1.05, uDist)) * b.visual.z;
    if (shellRim > maxRim) {
      maxRim = shellRim;
    }
    if (infl > 0.001) {
      let localScale = mix(1.0, b.params.z, infl);
      let dev = abs(1.0 - localScale);
      if (dev > bestDev) {
        bestDev = dev;
        outScale = localScale;
        bestInfl = infl;
        bestMode = u32(b.params.x + 0.5);
        bestGhost = infl * clamp(b.visual.x, 0.0, 1.0);
        tint = timeBubbleTint(bestMode);
      }
    }
  }
  return TimeBubbleEval(outScale, bestInfl, bestMode, bestGhost, maxRim, tint);
}

// Accumulates trailing temporal ghost echoes strictly along \`velocity\` for inside-bubble pixels.
// Skips pixels outside all bubbles (\`influence <= 0.001\`) and rejects the (2.0, 2.0) raster sentinel.
fn evalTimeBubbleGhost(
  uv: vec2f,
  relPos: vec3f,
  baseColor: vec3f,
  velocity: vec2f,
  sceneTex: texture_2d<f32>,
  linearSamp: sampler,
  uvMax: vec2f,
) -> vec3f {
  var outCol = baseColor;
  let ev = evalTimeBubbles(relPos);
  if (ev.influence > 0.001 && ev.ghostWeight > 0.001 && abs(velocity.x) < 1.5 && abs(velocity.y) < 1.5) {
    let vLen = length(velocity);
    if (vLen > 0.0003) {
      // Rewind bubbles project trails opposite to forward motion; slow/freeze stretch trails along motion.
      let trailDir = select(1.0, -1.25, ev.mode == 2u);
      let stepScale = clamp(vLen * 2.4, 0.002, 0.045) * ev.ghostWeight;
      let vDir = (velocity / vLen) * stepScale * trailDir;
      var ghostAcc = vec3f(0.0);
      var wAcc = 0.0;
      for (var k = 1; k <= 5; k++) {
        let kf = f32(k) / 5.0;
        let tapUv = clamp((uv + vDir * (kf * 1.6)) * uvMax, vec2f(0.0005), max(uvMax - vec2f(0.0005), vec2f(0.0005)));
        let tapCol = max(textureSampleLevel(sceneTex, linearSamp, tapUv, 0.0).rgb, vec3f(0.0));
        let tapW = (1.0 - kf * 0.72) * 0.34;
        // Subtle spectral split tinting older echoes with the bubble's temporal signature.
        let echoTint = mix(vec3f(1.0), ev.tint * 1.25, kf * 0.65);
        ghostAcc += tapCol * echoTint * tapW;
        wAcc += tapW;
      }
      if (wAcc > 1e-4) {
        let ghostRgb = ghostAcc / wAcc;
        outCol = mix(baseColor, max(baseColor, ghostRgb), clamp(ev.ghostWeight * 0.68, 0.0, 0.78));
      }
    }
  }
  return outCol;
}
`

const BUBBLE_PASS_WGSL = /* wgsl */ `
struct BubbleView {
  // xyz: forward, w: tanHalf
  fwdTan: vec4f,
  // xyz: right, w: aspect
  rightAspect: vec4f,
  // xyz: up, w: hasGhostInputs (0/1)
  upFlags: vec4f,
  // xy: active viewport (px), zw: uvMax (viewport / textureSize)
  viewUv: vec4f,
}

@group(0) @binding(0) var<uniform> bv: BubbleView;
@group(0) @binding(1) var<uniform> timeBubbles: TimeBubbleUniforms;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var velocityTex: texture_2d<f32>;
@group(0) @binding(4) var colorTex: texture_2d<f32>;
@group(0) @binding(5) var linearSamp: sampler;

${TIME_BUBBLE_WGSL}

@vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((idx << 1u) & 2u), f32(idx & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  var out = vec4f(0.0);
  let count = min(u32(max(timeBubbles.info.x, 0.0)), ${MAX_TIME_BUBBLES}u);
  if (count > 0u) {
    let depthDims = vec2f(textureDimensions(depthTex));
    let activeDims = select(depthDims, bv.viewUv.xy, bv.viewUv.x > 0.5 && bv.viewUv.y > 0.5);
    let uv = at.xy / max(activeDims, vec2f(1.0));
    let px = clamp(vec2i(at.xy), vec2i(0), max(vec2i(depthDims) - vec2i(1), vec2i(0)));
    let ndc = uv * 2.0 - 1.0;
    let rayOff = bv.fwdTan.xyz
      + bv.rightAspect.xyz * (ndc.x * bv.fwdTan.w * bv.rightAspect.w)
      - bv.upFlags.xyz * (ndc.y * bv.fwdTan.w);
    let rd = normalize(rayOff);

    let dRaw = textureLoad(depthTex, px, 0);
    let isSky = dRaw <= 0.0;
    let linZ = select(min(${NEAR.toFixed(1)} / max(dRaw, 1.0e-7), ${FAR.toFixed(1)}), ${FAR.toFixed(1)}, isSky);
    let sceneT = linZ / max(dot(rd, bv.fwdTan.xyz), 1e-4);
    let relSurf = rd * sceneT;

    // 1. Velocity-driven trailing temporal ghosts strictly on inside-bubble surfaces.
    var rgbAdd = vec3f(0.0);
    var alphaOut = 0.0;
    if (!isSky && bv.upFlags.w > 0.5) {
      let ev = evalTimeBubbles(relSurf);
      if (ev.influence > 0.001 && ev.ghostWeight > 0.001) {
        let vel = textureLoad(velocityTex, px, 0).xy;
        let uvMax = select(vec2f(1.0), bv.viewUv.zw, bv.viewUv.z > 0.001 && bv.viewUv.w > 0.001);
        let baseUv = clamp(uv * uvMax, vec2f(0.0005), max(uvMax - vec2f(0.0005), vec2f(0.0005)));
        let baseCol = max(textureSampleLevel(colorTex, linearSamp, baseUv, 0.0).rgb, vec3f(0.0));
        let ghosted = evalTimeBubbleGhost(uv, relSurf, baseCol, vel, colorTex, linearSamp, uvMax);
        rgbAdd += max(ghosted - baseCol, vec3f(0.0));
        // Subtle volumetric tint inside the bubble core.
        rgbAdd += ev.tint * (0.045 * ev.influence);
      }
    }

    // 2. Ray-sphere intersection for soft Fresnel bubble shells depth-faded against world geometry.
    for (var i = 0u; i < count; i++) {
      let b = timeBubbles.items[i];
      let c = b.centerRadius.xyz;
      let r = max(b.centerRadius.w, 1.0);
      let bDot = dot(c, rd);
      let cSq = dot(c, c) - r * r;
      let disc = bDot * bDot - cSq;
      if (disc <= 0.0) {
        continue;
      }
      let sq = sqrt(disc);
      let tEnter = max(bDot - sq, 0.0);
      let tExit = bDot + sq;
      if (tExit <= 0.0 || tEnter >= sceneT) {
        continue;
      }
      let hitPos = rd * tEnter;
      let sphN = normalize(hitPos - c);
      let fresnel = pow(1.0 - clamp(abs(dot(sphN, rd)), 0.0, 1.0), 2.6);
      let depthFade = smoothstep(0.0, 10.0, sceneT - tEnter);
      let ripple = 0.85 + 0.15 * sin(timeBubbles.info.y * 3.2 + hitPos.y * 0.25 + f32(i) * 1.9);
      let modeU = u32(b.params.x + 0.5);
      let shellTint = timeBubbleTint(modeU);
      let shellAmt = (0.06 + 0.42 * fresnel) * b.visual.z * depthFade * ripple;
      rgbAdd += shellTint * shellAmt;
      alphaOut = max(alphaOut, clamp(shellAmt * 0.35, 0.0, 0.45));
    }

    // Premultiplied linear HDR overlay: dst = src.rgb + dst * (1 - src.a).
    out = vec4f(rgbAdd, alphaOut);
  }
  return out;
}
`

/** One thing happening: the pieces that moved (from `a` to `b`, seven numbers each: where, and the turn), over `dt` ending at `t` of the world's clock, and how many edits the world had before and after. */
interface Entry { t: number; dt: number; ids: Int32Array; a: Float64Array; b: Float64Array; editsA: number; editsB: number; size: number }

const CODE = /* wgsl */ `
struct U {
  fwd: vec4f,    // the eye's forward; tan of half the view's height
  right: vec4f,  // its right; width over height
  up: vec4f,     // its up; the wall's clock (s)
  off: vec4f,    // where the motes were strewn from, from the eye (cells); how much they are there
  hue: vec4f,    // their light
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var depths: texture_depth_2d;
struct Mote { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) light: f32, @location(2) off: f32 }
// A mote: it does not move, so walking among them shows that nothing else does either. It twinkles by the wall's
// clock, is not seen right before the eye, and is gone some way off.
@vertex fn vs(@builtin(vertex_index) i: u32, @location(0) at: vec3f, @location(1) seed: f32) -> Mote {
  let corner = vec2f(f32(i & 1u), f32((i >> 1u) & 1u)) * 2.0 - 1.0;
  let p = at + u.off.xyz;
  let z = dot(p, u.fwd.xyz);
  let m = z / 10.0;
  let size = 0.2 + 0.42 * seed * seed;
  let q = p + (u.right.xyz * corner.x + u.up.xyz * corner.y) * size;
  let zq = dot(q, u.fwd.xyz);
  var out: Mote;
  out.pos = vec4f(dot(q, u.right.xyz) / (u.fwd.w * u.right.w), dot(q, u.up.xyz) / u.fwd.w, 0.5 * zq, zq);
  out.uv = corner;
  let twinkle = 0.55 + 0.45 * sin(u.up.w * (0.7 + 1.6 * seed) + seed * 40.0);
  out.light = twinkle * smoothstep(0.6, 2.5, m) * (1.0 - smoothstep(22.0, 34.0, m)) * u.off.w;
  out.off = z;
  return out;
}
@fragment fn fs(in: Mote) -> @location(0) vec4f {
  let r = length(in.uv);
  let a = exp(-r * r * 5.0) + 0.6 * exp(-r * 26.0);
  // (whatever stands nearer than it does hides it)
  let d = textureLoad(depths, vec2i(in.pos.xy), 0);
  let behind = select(${FAR.toFixed(1)}, min(${NEAR.toFixed(1)} / max(d, 1.0e-7), ${FAR.toFixed(1)}), d > 0.0);
  let seen = 1.0 - smoothstep(behind - 0.5, behind + 0.5, in.off);
  return vec4f(u.hue.rgb * a * in.light * seen * (1.0 - smoothstep(0.85, 1.0, r)), 0.0);
}
`

function smoothstep01(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(edge1 - edge0, 1e-6)))
  return t * t * (3 - 2 * t)
}

function bubbleModeNum(mode: TimeBubbleMode): number {
  switch (mode) {
    case 'slow': return 0
    case 'freeze': return 1
    case 'rewind': return 2
  }
}

function bubbleCoreScale(mode: TimeBubbleMode, strength: number, slowScale: number, rewindRate: number): number {
  const s = Math.max(0, Math.min(1, strength))
  switch (mode) {
    case 'slow': return 1 + (Math.max(0.01, Math.min(0.99, slowScale)) - 1) * s
    case 'freeze': return 1 - s
    case 'rewind': return 1 - (1 + Math.max(0.1, rewindRate)) * s
  }
}

/**
 * Creates a standalone spatial `TimeBubble` sphere manager (`slow`, `freeze`, `rewind`)
 * with f64 world centers, smooth radial feathering, `timeScaleAt(pos)`, and GPU uniform packing.
 */
export function createTimeBubbles(): TimeBubbleManager {
  interface BubbleSlot {
    active: boolean
    id: number
    mode: TimeBubbleMode
    cx: number; cy: number; cz: number
    radius: number
    strength: number
    slowScale: number
    rewindRate: number
    feather: number
    ghostStrength: number
    age: number
    ttl: number
  }
  const slots: BubbleSlot[] = Array.from({ length: MAX_TIME_BUBBLES }, () => ({
    active: false, id: 0, mode: 'slow' as TimeBubbleMode,
    cx: 0, cy: 0, cz: 0, radius: 40, strength: 1,
    slowScale: 0.15, rewindRate: 1.5, feather: 0.18, ghostStrength: 0.85,
    age: 0, ttl: Infinity,
  }))
  const defaultUniformOut = new Float32Array(new ArrayBuffer(TIME_BUBBLE_UNIFORM_BYTES))
  let nextId = 1
  let liveCount = 0

  const findSlot = (id: number): number => {
    for (let i = 0; i < MAX_TIME_BUBBLES; i++) {
      if (slots[i].active && slots[i].id === id) return i
    }
    return -1
  }

  const manager: TimeBubbleManager = {
    get count() { return liveCount },

    spawn(input) {
      let idx = input.id !== undefined ? findSlot(input.id) : -1
      if (idx < 0) {
        let oldestIdx = 0
        let oldestAge = -1
        for (let i = 0; i < MAX_TIME_BUBBLES; i++) {
          if (!slots[i].active) {
            idx = i
            liveCount++
            break
          }
          if (slots[i].age > oldestAge) {
            oldestAge = slots[i].age
            oldestIdx = i
          }
        }
        if (idx < 0) idx = oldestIdx
      }
      const s = slots[idx]
      const id = input.id ?? nextId++
      s.active = true
      s.id = id
      s.mode = input.mode
      s.cx = input.center[0]
      s.cy = input.center[1]
      s.cz = input.center[2]
      s.radius = Math.max(2, input.radius)
      s.strength = Math.max(0, Math.min(1, input.strength ?? 1))
      s.slowScale = Math.max(0.01, Math.min(0.99, input.slowScale ?? 0.15))
      s.rewindRate = Math.max(0.1, Math.min(4.0, input.rewindRate ?? 1.5))
      s.feather = Math.max(0.02, Math.min(0.5, input.feather ?? 0.18))
      s.ghostStrength = Math.max(0, Math.min(1, input.ghostStrength ?? 0.85))
      s.age = 0
      s.ttl = input.ttl !== undefined ? Math.max(0.05, input.ttl) : Infinity
      return id
    },

    update(id, patch) {
      const idx = findSlot(id)
      if (idx < 0) return false
      const s = slots[idx]
      if (patch.mode !== undefined) s.mode = patch.mode
      if (patch.center !== undefined) { s.cx = patch.center[0]; s.cy = patch.center[1]; s.cz = patch.center[2] }
      if (patch.radius !== undefined) s.radius = Math.max(2, patch.radius)
      if (patch.strength !== undefined) s.strength = Math.max(0, Math.min(1, patch.strength))
      if (patch.slowScale !== undefined) s.slowScale = Math.max(0.01, Math.min(0.99, patch.slowScale))
      if (patch.rewindRate !== undefined) s.rewindRate = Math.max(0.1, Math.min(4.0, patch.rewindRate))
      if (patch.feather !== undefined) s.feather = Math.max(0.02, Math.min(0.5, patch.feather))
      if (patch.ghostStrength !== undefined) s.ghostStrength = Math.max(0, Math.min(1, patch.ghostStrength))
      if (patch.ttl !== undefined) s.ttl = Math.max(0.05, patch.ttl)
      return true
    },

    remove(id) {
      const idx = findSlot(id)
      if (idx < 0) return false
      slots[idx].active = false
      liveCount = Math.max(0, liveCount - 1)
      return true
    },

    clear() {
      for (let i = 0; i < MAX_TIME_BUBBLES; i++) slots[i].active = false
      liveCount = 0
    },

    list() {
      const out: TimeBubbleState[] = []
      for (let i = 0; i < MAX_TIME_BUBBLES; i++) {
        const s = slots[i]
        if (!s.active) continue
        out.push({
          id: s.id,
          mode: s.mode,
          center: [s.cx, s.cy, s.cz],
          radius: s.radius,
          strength: s.strength,
          timeScale: bubbleCoreScale(s.mode, s.strength, s.slowScale, s.rewindRate),
          feather: s.feather,
          ghostStrength: s.ghostStrength,
          age: s.age,
          ttl: s.ttl,
        })
      }
      return out
    },

    step(realDt) {
      if (!(realDt > 0) || liveCount === 0) return
      const h = Math.min(realDt, 0.1)
      let alive = 0
      for (let i = 0; i < MAX_TIME_BUBBLES; i++) {
        const s = slots[i]
        if (!s.active) continue
        s.age += h
        if (Number.isFinite(s.ttl) && s.age >= s.ttl) {
          s.active = false
          continue
        }
        alive++
      }
      liveCount = alive
    },

    sampleAt(pos) {
      let outScale = 1
      let bestInfl = 0
      let bestDev = 0
      let bestMode: TimeBubbleMode | null = null
      let bestGhost = 0
      let bestId = 0
      if (liveCount > 0) {
        const px = pos[0], py = pos[1], pz = pos[2]
        for (let i = 0; i < MAX_TIME_BUBBLES; i++) {
          const s = slots[i]
          if (!s.active) continue
          const dx = px - s.cx, dy = py - s.cy, dz = pz - s.cz
          const dist = Math.hypot(dx, dy, dz)
          const uDist = dist / s.radius
          if (uDist >= 1) continue
          const fadeOut = Number.isFinite(s.ttl) ? Math.min(1, Math.max(0, (s.ttl - s.age) / 0.35)) : 1
          const fadeIn = Math.min(1, (s.age + 0.04) / 0.14)
          const effStrength = s.strength * fadeIn * fadeOut
          const infl = (1 - smoothstep01(1 - s.feather, 1, uDist)) * effStrength
          if (infl <= 1e-4) continue
          const coreScale = bubbleCoreScale(s.mode, 1, s.slowScale, s.rewindRate)
          const localScale = 1 + (coreScale - 1) * infl
          const dev = Math.abs(1 - localScale)
          if (dev > bestDev) {
            bestDev = dev
            outScale = localScale
            bestInfl = infl
            bestMode = s.mode
            bestGhost = infl * s.ghostStrength
            bestId = s.id
          }
        }
      }
      return { timeScale: outScale, influence: bestInfl, mode: bestMode, ghostWeight: bestGhost, bubbleId: bestId }
    },

    timeScaleAt(pos) {
      return manager.sampleAt(pos).timeScale
    },

    packUniforms(view, realT, globalRewind = 0, out = defaultUniformOut) {
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      let packed = 0
      for (let i = 0; i < MAX_TIME_BUBBLES; i++) {
        const s = slots[i]
        if (!s.active) continue
        const fadeOut = Number.isFinite(s.ttl) ? Math.min(1, Math.max(0, (s.ttl - s.age) / 0.35)) : 1
        const fadeIn = Math.min(1, (s.age + 0.04) / 0.14)
        const effStrength = s.strength * fadeIn * fadeOut
        if (effStrength <= 0.002) continue
        const o = 4 + packed * 12
        const coreScale = bubbleCoreScale(s.mode, 1, s.slowScale, s.rewindRate)
        out[o + 0] = s.cx - ex
        out[o + 1] = s.cy - ey
        out[o + 2] = s.cz - ez
        out[o + 3] = s.radius
        out[o + 4] = bubbleModeNum(s.mode)
        out[o + 5] = effStrength
        out[o + 6] = coreScale
        out[o + 7] = s.feather
        out[o + 8] = s.ghostStrength
        out[o + 9] = s.age
        out[o + 10] = Math.min(1, fadeIn * fadeOut)
        out[o + 11] = 1 / (s.radius * s.radius)
        packed++
      }
      out[0] = packed
      out[1] = realT
      out[2] = Math.max(0, Math.min(1, globalRewind))
      out[3] = 0
      return out
    },
  }
  return manager
}

function cloneAction(a: TimeCloneAction): TimeCloneAction {
  return {
    kind: a.kind,
    ...(a.tag !== undefined ? { tag: a.tag } : {}),
    ...(a.target !== undefined ? { target: [a.target[0], a.target[1], a.target[2]] as const } : {}),
    ...(a.value !== undefined ? { value: a.value } : {}),
  }
}

function cloneInput(inp: TimeCloneInput): TimeCloneInput {
  return {
    moveX: inp.moveX,
    moveY: inp.moveY,
    rise: inp.rise,
    yaw: inp.yaw,
    pitch: inp.pitch,
    buttons: inp.buttons | 0,
    ...(inp.vehicleId !== undefined ? { vehicleId: inp.vehicleId } : {}),
  }
}

function lerpAngleShortest(a: number, b: number, t: number): number {
  const diff = Math.atan2(Math.sin(b - a), Math.cos(b - a))
  return a + diff * t
}

function nlerpQuat(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
  t: number,
): [number, number, number, number] {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
  const s = dot < 0 ? -1 : 1
  const g = 1 - t
  const x = a[0] * g + b[0] * s * t
  const y = a[1] * g + b[1] * s * t
  const z = a[2] * g + b[2] * s * t
  const w = a[3] * g + b[3] * s * t
  const l = Math.hypot(x, y, z, w) || 1
  return [x / l, y / l, z / l, w / l]
}

const EMPTY_INPUT: TimeCloneInput = { moveX: 0, moveY: 0, rise: 0, yaw: 0, pitch: 0, buttons: 0 }

/**
 * Deterministic 10-second `TimeClone` input/pose/action ring recorder & playback ghost
 * for solo two-person stunts and heists (#601).
 */
export function createTimeClone(options: TimeCloneOptions = {}): TimeCloneRecorder {
  const maxDuration = Math.max(0.5, options.maxDuration ?? TIME_CLONE_DURATION)
  const sampleRate = Math.max(10, Math.min(120, Math.round(options.sampleRate ?? TIME_CLONE_HZ)))
  const fixedDt = 1 / sampleRate
  const capacity = Math.max(2, Math.round(maxDuration * sampleRate))

  let state: TimeCloneState = 'idle'
  let seed = 0
  let loop = options.loop ?? false
  let rate = 1
  let playhead = 0
  let lastPlayTick = -1

  // Rolling ring buffer during recording; unwrapped into `clipFrames` on `stopRecording()`.
  const ring: (TimeCloneFrame | null)[] = new Array(capacity).fill(null)
  let ringWrite = 0
  let ringCount = 0
  let recordAcc = 0
  let pendingActions: TimeCloneAction[] = []
  let clipFrames: TimeCloneFrame[] = []
  let clipDuration = 0

  const commitFrame = (
    pose: TimeClonePose,
    input: TimeCloneInput,
    actions: readonly TimeCloneAction[],
  ): void => {
    const rot = pose.rot ?? [0, 0, 0, 1]
    const rl = Math.hypot(rot[0], rot[1], rot[2], rot[3]) || 1
    const vel = pose.vel ?? [0, 0, 0]
    const yaw = pose.yaw ?? input.yaw
    const pitch = pose.pitch ?? input.pitch
    const tick = ringCount < capacity ? ringCount : ringWrite
    ring[ringWrite] = {
      tick,
      time: tick * fixedDt,
      pos: [pose.pos[0], pose.pos[1], pose.pos[2]],
      vel: [vel[0], vel[1], vel[2]],
      rot: [rot[0] / rl, rot[1] / rl, rot[2] / rl, rot[3] / rl],
      yaw,
      pitch,
      input: cloneInput(input),
      actions: actions.length ? actions.map(cloneAction) : [],
    }
    ringWrite = (ringWrite + 1) % capacity
    if (ringCount < capacity) ringCount++
  }

  const unwrapRing = (): void => {
    clipFrames = []
    if (ringCount === 0) {
      clipDuration = 0
      return
    }
    const start = ringCount < capacity ? 0 : ringWrite
    for (let i = 0; i < ringCount; i++) {
      const src = ring[(start + i) % capacity]
      if (!src) continue
      clipFrames.push({
        tick: i,
        time: i * fixedDt,
        pos: src.pos,
        vel: src.vel,
        rot: src.rot,
        yaw: src.yaw,
        pitch: src.pitch,
        input: src.input,
        actions: src.actions,
      })
    }
    clipDuration = clipFrames.length > 1 ? (clipFrames.length - 1) * fixedDt : 0
  }

  const buildSample = (
    tSec: number,
    firedActions: readonly TimeCloneAction[],
    looped: boolean,
    finished: boolean,
  ): TimeClonePlaybackSample => {
    const n = clipFrames.length
    if (n === 0) {
      return {
        active: false,
        state,
        time: 0,
        duration: 0,
        progress: 0,
        tick: 0,
        pos: [0, 0, 0],
        vel: [0, 0, 0],
        rot: [0, 0, 0, 1],
        yaw: 0,
        pitch: 0,
        input: EMPTY_INPUT,
        firedActions,
        looped,
        finished,
      }
    }
    const clampedT = Math.max(0, Math.min(clipDuration, tSec))
    const exactIdx = clipDuration > 0 ? clampedT * sampleRate : 0
    const i0 = Math.max(0, Math.min(n - 1, Math.floor(exactIdx)))
    const i1 = Math.min(n - 1, i0 + 1)
    const frac = i1 > i0 ? Math.max(0, Math.min(1, exactIdx - i0)) : 0
    const f0 = clipFrames[i0]
    const f1 = clipFrames[i1]
    const g = 1 - frac
    return {
      active: state === 'playing' || state === 'paused',
      state,
      time: clampedT,
      duration: clipDuration,
      progress: clipDuration > 0 ? clampedT / clipDuration : 0,
      tick: i0,
      pos: [
        f0.pos[0] * g + f1.pos[0] * frac,
        f0.pos[1] * g + f1.pos[1] * frac,
        f0.pos[2] * g + f1.pos[2] * frac,
      ],
      vel: [
        f0.vel[0] * g + f1.vel[0] * frac,
        f0.vel[1] * g + f1.vel[1] * frac,
        f0.vel[2] * g + f1.vel[2] * frac,
      ],
      rot: nlerpQuat(f0.rot, f1.rot, frac),
      yaw: lerpAngleShortest(f0.yaw, f1.yaw, frac),
      pitch: f0.pitch * g + f1.pitch * frac,
      input: {
        moveX: f0.input.moveX * g + f1.input.moveX * frac,
        moveY: f0.input.moveY * g + f1.input.moveY * frac,
        rise: f0.input.rise * g + f1.input.rise * frac,
        yaw: lerpAngleShortest(f0.input.yaw, f1.input.yaw, frac),
        pitch: f0.input.pitch * g + f1.input.pitch * frac,
        buttons: f0.input.buttons,
        ...(f0.input.vehicleId !== undefined ? { vehicleId: f0.input.vehicleId } : {}),
      },
      firedActions,
      looped,
      finished,
    }
  }

  const recorder: TimeCloneRecorder = {
    get state() { return state },
    get duration() { return state === 'recording' ? Math.max(0, ringCount - 1) * fixedDt : clipDuration },
    get maxDuration() { return maxDuration },
    get sampleRate() { return sampleRate },
    get frameCount() { return state === 'recording' ? ringCount : clipFrames.length },
    get playhead() { return playhead },
    get seed() { return seed },

    startRecording(recSeed = 0) {
      ring.fill(null)
      ringWrite = 0
      ringCount = 0
      recordAcc = 0
      pendingActions = []
      clipFrames = []
      clipDuration = 0
      playhead = 0
      lastPlayTick = -1
      seed = recSeed | 0
      state = 'recording'
    },

    recordSample(dt, pose, input, actions) {
      if (state !== 'recording') return 0
      if (actions && actions.length) {
        for (let i = 0; i < actions.length; i++) pendingActions.push(cloneAction(actions[i]))
      }
      let committed = 0
      // Capture initial frame immediately on first sample so short taps still hold a valid clip.
      if (ringCount === 0) {
        const act = pendingActions
        pendingActions = []
        commitFrame(pose, input, act)
        committed++
      }
      const h = Math.min(Math.max(dt, 0), 0.25)
      recordAcc += h
      while (recordAcc >= fixedDt) {
        recordAcc -= fixedDt
        const act = pendingActions
        pendingActions = []
        commitFrame(pose, input, act)
        committed++
      }
      return committed
    },

    stopRecording() {
      if (state !== 'recording') return clipDuration
      unwrapRing()
      // Flush any trailing actions onto the final frame so nothing pressed on release is dropped.
      if (pendingActions.length && clipFrames.length) {
        const last = clipFrames[clipFrames.length - 1]
        clipFrames[clipFrames.length - 1] = {
          ...last,
          actions: [...last.actions, ...pendingActions],
        }
      }
      pendingActions = []
      state = clipFrames.length > 0 ? 'ready' : 'idle'
      playhead = 0
      lastPlayTick = -1
      return clipDuration
    },

    startPlayback(opts = {}) {
      if (state === 'recording') recorder.stopRecording()
      if (clipFrames.length === 0) return false
      loop = opts.loop ?? loop
      rate = opts.rate ?? 1
      playhead = Math.max(0, Math.min(clipDuration, opts.startTime ?? 0))
      lastPlayTick = Math.floor(playhead * sampleRate) - 1
      state = 'playing'
      return true
    },

    pausePlayback() {
      if (state === 'playing') state = 'paused'
    },

    resumePlayback() {
      if (state === 'paused' && clipFrames.length > 0) state = 'playing'
    },

    stopPlayback() {
      if (state === 'playing' || state === 'paused') {
        state = clipFrames.length > 0 ? 'ready' : 'idle'
        playhead = 0
        lastPlayTick = -1
      }
    },

    stepPlayback(dt, localTimeScale = 1) {
      if (state !== 'playing' || clipFrames.length === 0) {
        return buildSample(playhead, [], false, false)
      }
      const h = Math.min(Math.max(dt, 0), 0.1)
      const delta = h * rate * localTimeScale
      const prevTick = lastPlayTick
      let nextTime = playhead + delta
      let looped = false
      let finished = false
      const fired: TimeCloneAction[] = []

      const collectRange = (fromExcl: number, toIncl: number) => {
        const n = clipFrames.length
        if (toIncl > fromExcl) {
          const start = Math.max(0, fromExcl + 1)
          const end = Math.min(n - 1, toIncl)
          for (let t = start; t <= end; t++) {
            const acts = clipFrames[t].actions
            for (let k = 0; k < acts.length; k++) fired.push(acts[k])
          }
        } else if (toIncl < fromExcl) {
          const start = Math.min(n - 1, fromExcl - 1)
          const end = Math.max(0, toIncl)
          for (let t = start; t >= end; t--) {
            const acts = clipFrames[t].actions
            for (let k = 0; k < acts.length; k++) fired.push(acts[k])
          }
        }
      }

      if (clipDuration <= 0) {
        if (prevTick < 0) collectRange(-1, 0)
        lastPlayTick = 0
        if (!loop) {
          finished = true
          state = 'ready'
        }
      } else if (delta > 0) {
        if (nextTime >= clipDuration) {
          collectRange(prevTick, clipFrames.length - 1)
          if (loop) {
            nextTime = nextTime % clipDuration
            looped = true
            const wrapTick = Math.floor(nextTime * sampleRate)
            collectRange(-1, wrapTick)
            lastPlayTick = wrapTick
          } else {
            nextTime = clipDuration
            lastPlayTick = clipFrames.length - 1
            finished = true
            state = 'ready'
          }
        } else {
          const curTick = Math.floor(nextTime * sampleRate)
          collectRange(prevTick, curTick)
          lastPlayTick = curTick
        }
      } else if (delta < 0) {
        if (nextTime <= 0) {
          collectRange(prevTick, 0)
          if (loop) {
            nextTime = clipDuration + (nextTime % clipDuration)
            looped = true
            const wrapTick = Math.min(clipFrames.length - 1, Math.floor(nextTime * sampleRate))
            lastPlayTick = wrapTick
          } else {
            nextTime = 0
            lastPlayTick = 0
            finished = true
            state = 'ready'
          }
        } else {
          const curTick = Math.floor(nextTime * sampleRate)
          collectRange(prevTick, curTick)
          lastPlayTick = curTick
        }
      } else if (prevTick < 0) {
        const curTick = Math.floor(playhead * sampleRate)
        collectRange(-1, curTick)
        lastPlayTick = curTick
      }

      playhead = nextTime
      const samp = buildSample(playhead, fired, looped, finished)
      if (fired.length && options.onAction) {
        for (let i = 0; i < fired.length; i++) options.onAction(fired[i], samp)
      }
      return samp
    },

    sampleAt(timeSec) {
      return buildSample(timeSec, [], false, false)
    },

    exportClip() {
      if (state === 'recording') unwrapRing()
      return {
        version: 1,
        seed,
        sampleRate,
        maxDuration,
        duration: clipDuration,
        frames: clipFrames.map((f) => ({
          tick: f.tick,
          time: f.time,
          pos: [f.pos[0], f.pos[1], f.pos[2]],
          vel: [f.vel[0], f.vel[1], f.vel[2]],
          rot: [f.rot[0], f.rot[1], f.rot[2], f.rot[3]],
          yaw: f.yaw,
          pitch: f.pitch,
          input: cloneInput(f.input),
          actions: f.actions.map(cloneAction),
        })),
      }
    },

    importClip(clip) {
      ring.fill(null)
      ringWrite = 0
      ringCount = 0
      recordAcc = 0
      pendingActions = []
      seed = clip.seed | 0
      clipFrames = clip.frames.slice(0, capacity).map((f, idx) => ({
        tick: idx,
        time: idx / Math.max(10, clip.sampleRate || sampleRate),
        pos: [f.pos[0], f.pos[1], f.pos[2]],
        vel: [f.vel[0], f.vel[1], f.vel[2]],
        rot: [f.rot[0], f.rot[1], f.rot[2], f.rot[3]],
        yaw: f.yaw,
        pitch: f.pitch,
        input: cloneInput(f.input),
        actions: f.actions.map(cloneAction),
      }))
      clipDuration = clipFrames.length > 1 ? clipFrames[clipFrames.length - 1].time : 0
      playhead = 0
      lastPlayTick = -1
      state = clipFrames.length > 0 ? 'ready' : 'idle'
    },

    clear() {
      ring.fill(null)
      ringWrite = 0
      ringCount = 0
      recordAcc = 0
      pendingActions = []
      clipFrames = []
      clipDuration = 0
      playhead = 0
      lastPlayTick = -1
      state = 'idle'
    },
  }
  return recorder
}

// The time key is available on every tier. Start both pipelines with the city
// downloads and share the exact layouts with the tool, without allocating its history.
const rewindPipelines = new WeakMap<GPUDevice, Map<GPUTextureFormat, ReturnType<typeof buildRewindPipelines>>>()

export function warmRewindPipelines(device: GPUDevice, format: GPUTextureFormat) {
  let formats = rewindPipelines.get(device)
  if (!formats) { formats = new Map(); rewindPipelines.set(device, formats) }
  const current = formats.get(format)
  if (current) return current
  const pending = buildRewindPipelines(device, format)
  formats.set(format, pending)
  pending.catch(() => formats.delete(format))
  return pending
}

async function buildRewindPipelines(device: GPUDevice, format: GPUTextureFormat) {
  const module = await shader(device, 'rewind motes', CODE)
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  const pipeline = await createRenderPipelineAsync(device, {
    label: 'rewind motes', layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: { module, entryPoint: 'vs', buffers: [{ arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32' }] }] },
    fragment: { module, entryPoint: 'fs', targets: [{ format, blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }] },
    primitive: { topology: 'triangle-strip', cullMode: 'none' },
  }, { warmPhase: 'first5m' })
  const bubbleModule = await shader(device, 'rewind time bubbles', BUBBLE_PASS_WGSL)
  const bubbleLayout = device.createBindGroupLayout({
    label: 'rewind-bubble-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  })
  const bubblePipeline = await createRenderPipelineAsync(device, {
    label: 'rewind time bubbles',
    layout: device.createPipelineLayout({ bindGroupLayouts: [bubbleLayout] }),
    vertex: { module: bubbleModule, entryPoint: 'vs' },
    fragment: {
      module: bubbleModule,
      entryPoint: 'fs',
      targets: [{
        format,
        blend: {
          color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
        },
      }],
    },
  }, { warmPhase: 'first5m' })
  return { layout, pipeline, bubbleLayout, bubblePipeline }
}

export async function createRewind(gpu: Gpu, format: GPUTextureFormat = gpu.sceneFormat, options: RewindOptions = {}): Promise<Rewind> {
  const { device } = gpu
  const { layout, pipeline, bubbleLayout, bubblePipeline } = await warmRewindPipelines(device, format)
  const block = device.createBuffer({ label: 'rewind', size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const strewn = new Float32Array(MOTES * 4), motes = device.createBuffer({ label: 'rewind motes', size: strewn.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const binds = new WeakMap<GPUTextureView, GPUBindGroup>()
  const uniforms = new Float32Array(20)
  /** Where the motes were strewn from: they are kept from there, so that far from the world's corner nothing wobbles. */
  const anchor: V3 = [0, 0, 0]

  // ── localized spatial TimeBubbles + 10-second TimeClone ──
  const bubbles = createTimeBubbles()
  const timeClone = createTimeClone()
  const bubbleUniforms = device.createBuffer({
    label: 'rewind-time-bubbles',
    size: TIME_BUBBLE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const bubbleUniformData = new Float32Array(new ArrayBuffer(TIME_BUBBLE_UNIFORM_BYTES))
  device.queue.writeBuffer(bubbleUniforms, 0, bubbleUniformData)

  const bubbleViewBuf = device.createBuffer({
    label: 'rewind-bubble-view',
    size: 64,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const bubbleViewF32 = new Float32Array(new ArrayBuffer(64))
  const bubbleSampler = device.createSampler({
    label: 'rewind-bubble-linear',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })
  const dummyVelTex = device.createTexture({
    label: 'rewind-bubble-vel-dummy',
    size: [1, 1],
    format: 'rg16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  const dummyColorTex = device.createTexture({
    label: 'rewind-bubble-col-dummy',
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  const dummyVelView = dummyVelTex.createView()
  const dummyColorView = dummyColorTex.createView()

  let cachedBubbleDepth: GPUTextureView | null = null
  let cachedBubbleVel: GPUTextureView | null = null
  let cachedBubbleCol: GPUTextureView | null = null
  let cachedBubbleBind: GPUBindGroup | null = null

  // ── what is written down ──
  // (`wt` is the world's own time, in seconds: each entry is stamped with it, and winding back runs it down)
  let log: Entry[] = [], bytes = 0, acc = 0, wt = 0, forgetting = 0
  /** Each piece as it was last written down (seven numbers), and whether it was seen at the last look. */
  const known = new Map<number, Float64Array>(), seenNow = new Set<number>()
  let editsNow = -1, ids = new Int32Array(256), from = new Float64Array(256 * 7), to = new Float64Array(256 * 7), lastPieces: Iterable<Piece> | null = null, lastEdits = 0
  const note = (dt: number, pieces: Iterable<Piece>, edits: number) => {
    if (editsNow < 0) editsNow = edits
    let n = 0
    seenNow.clear()
    for (const p of pieces) {
      seenNow.add(p.id)
      const was = known.get(p.id)
      // (a piece seen for the first time is only taken note of: it has not moved yet)
      if (!was) { known.set(p.id, Float64Array.of(p.pos[0], p.pos[1], p.pos[2], p.rot[0], p.rot[1], p.rot[2], p.rot[3])); continue }
      if (Math.abs(p.pos[0] - was[0]) + Math.abs(p.pos[1] - was[1]) + Math.abs(p.pos[2] - was[2]) <= MOVED && Math.abs(p.rot[0] - was[3]) + Math.abs(p.rot[1] - was[4]) + Math.abs(p.rot[2] - was[5]) + Math.abs(p.rot[3] - was[6]) <= TURNED) continue
      if (n === ids.length) { const i2 = new Int32Array(n * 2), f2 = new Float64Array(n * 14), t2 = new Float64Array(n * 14); i2.set(ids); f2.set(from); t2.set(to); ids = i2; from = f2; to = t2 }
      from.set(was, n * 7)
      was[0] = p.pos[0]; was[1] = p.pos[1]; was[2] = p.pos[2]; was[3] = p.rot[0]; was[4] = p.rot[1]; was[5] = p.rot[2]; was[6] = p.rot[3]
      to.set(was, n * 7)
      ids[n++] = p.id
    }
    // (a piece that is no more is forgotten: it cannot be wound back to)
    if (known.size > seenNow.size) for (const id of known.keys()) if (!seenNow.has(id)) known.delete(id)
    // (while it is forgetting, what has changed is taken as how things are, and not written down)
    const quiet = forgetting > 0
    if (quiet) forgetting -= dt
    const was = editsNow
    editsNow = edits
    if (quiet || (!n && edits === was)) return
    const e: Entry = { t: wt, dt, ids: ids.slice(0, n), a: from.slice(0, n * 7), b: to.slice(0, n * 7), editsA: was, editsB: edits, size: 96 + n * 116 }
    log.push(e); bytes += e.size
    const mostBytes = rewindBudgetBytes()
    while (bytes > mostBytes && log.length > 1) {
      const gone = log.shift()!
      bytes -= gone.size
      releaseEntry(gone)
    }
  }

  // ── going back over it ──
  let state: RewindState = 'live', frac = 0, speed = 0, wound = false, backFor = 0, pressed = false, heldFor = 0, fresh = false, woundNow = false, most = 1
  let skipTo = NaN, skipRate = 0
  /** The pieces winding back has moved: each is handed back when time is let go. */
  const moved = new Set<number>()
  const pos: V3 = [0, 0, 0], rot: [number, number, number, number] = [0, 0, 0, 1], vel: V3 = [0, 0, 0], spin: V3 = [0, 0, 0]
  /** The pieces of an entry, somewhere between as it left them (f 0) and as it found them (f 1). */
  const put = (e: Entry, f: number) => {
    const g = 1 - f, { a, b } = e
    for (let i = 0; i < e.ids.length; i++) {
      const o = i * 7, id = e.ids[i], was = known.get(id)
      if (!was) continue
      // (the turn: between the two by the shorter way)
      const d = a[o + 3] * b[o + 3] + a[o + 4] * b[o + 4] + a[o + 5] * b[o + 5] + a[o + 6] * b[o + 6] < 0 ? -1 : 1
      const x = b[o + 3] * g + d * a[o + 3] * f, y = b[o + 4] * g + d * a[o + 4] * f, z = b[o + 5] * g + d * a[o + 5] * f, w = b[o + 6] * g + d * a[o + 6] * f, l = Math.hypot(x, y, z, w) || 1
      was[0] = b[o] * g + a[o] * f; was[1] = b[o + 1] * g + a[o + 1] * f; was[2] = b[o + 2] * g + a[o + 2] * f; was[3] = x / l; was[4] = y / l; was[5] = z / l; was[6] = w / l
      moved.add(id)
      if (api.onPose) { pos[0] = was[0]; pos[1] = was[1]; pos[2] = was[2]; rot[0] = was[3]; rot[1] = was[4]; rot[2] = was[5]; rot[3] = was[6]; api.onPose(id, pos, rot) }
    }
  }
  const undo = (e: Entry) => {
    put(e, 1)
    if (e.editsA !== e.editsB) api.onUndoEdits?.(e.editsA)
    editsNow = e.editsA
  }
  const cue = (what: 'stop' | 'back' | 'still' | 'go') => options.onCue?.(what)

  // ── what is seen of it ──
  let on = 0, gold = 0, streak = 0, inkFor = 0, wave = 9, flash = 0, wroteFlash = false, strewnOnce = false
  const strew = (view: View | undefined) => {
    const eye = view ? view.eye : anchor
    anchor[0] = Math.round(eye[0]); anchor[1] = Math.round(eye[1]); anchor[2] = Math.round(eye[2])
    for (let i = 0; i < MOTES; i++) {
      const a = Math.random() * 6.283, r = (1.2 + 22 * Math.random() ** 0.7) * M, x = Math.cos(a) * r, z = Math.sin(a) * r
      const floor = options.ground ? options.ground(Math.round(anchor[0] + x), Math.round(anchor[2] + z)) - anchor[1] : -1.7 * M
      strewn[i * 4] = x; strewn[i * 4 + 1] = floor + (0.2 + 5.5 * Math.random() ** 1.6) * M; strewn[i * 4 + 2] = z; strewn[i * 4 + 3] = Math.random()
    }
    device.queue.writeBuffer(motes, 0, strewn)
    strewnOnce = true
  }
  const stop = (view: View | undefined) => {
    // (what has happened since the last entry is written down first, so that nothing is left out of what can be gone back over)
    if (lastPieces) note(Math.max(acc, 1e-3), lastPieces, lastEdits)
    acc = 0
    state = 'frozen'; frac = 0; speed = 0; wound = false; backFor = 0; most = Math.max(1, log.length)
    skipTo = NaN; skipRate = 0
    inkFor = 0.09; wave = 0; flash = 1
    moved.clear()
    strew(view)
    cue('stop')
  }
  /** Time is let go: if it was wound back, each piece it moved is handed back as it is now drawn, going as it was. */
  const letGo = () => {
    if (wound) {
      if (frac > 0 && log.length) { const e = log.pop()!; bytes -= e.size; undo(e); releaseEntry(e); wt = e.t - e.dt; frac = 0 }
      const e = log[log.length - 1], going = new Map<number, number>()
      if (e && e.dt >= 0.5 / RATE) for (let i = 0; i < e.ids.length; i++) going.set(e.ids[i], i)
      for (const id of moved) {
        const was = known.get(id)
        if (!was || !api.onResumePose) continue
        vel[0] = vel[1] = vel[2] = spin[0] = spin[1] = spin[2] = 0
        const i = going.get(id)
        if (e && i !== undefined) {
          const o = i * 7, a = e.a, b = e.b
          vel[0] = (b[o] - a[o]) / e.dt; vel[1] = (b[o + 1] - a[o + 1]) / e.dt; vel[2] = (b[o + 2] - a[o + 2]) / e.dt
          // (how it was turning: twice the vector part of what turned it from then to now, over the time)
          const x = b[o + 6] * -a[o + 3] + b[o + 3] * a[o + 6] + b[o + 4] * -a[o + 5] - b[o + 5] * -a[o + 4], y = b[o + 6] * -a[o + 4] - b[o + 3] * -a[o + 5] + b[o + 4] * a[o + 6] + b[o + 5] * -a[o + 3], z = b[o + 6] * -a[o + 5] + b[o + 3] * -a[o + 4] - b[o + 4] * -a[o + 3] + b[o + 5] * a[o + 6]
          const w = b[o + 6] * a[o + 6] + b[o + 3] * a[o + 3] + b[o + 4] * a[o + 4] + b[o + 5] * a[o + 5], sgn = w < 0 ? -2 : 2
          spin[0] = Math.max(-12, Math.min(12, (sgn * x) / e.dt)); spin[1] = Math.max(-12, Math.min(12, (sgn * y) / e.dt)); spin[2] = Math.max(-12, Math.min(12, (sgn * z) / e.dt))
        }
        pos[0] = was[0]; pos[1] = was[1]; pos[2] = was[2]; rot[0] = was[3]; rot[1] = was[4]; rot[2] = was[5]; rot[3] = was[6]
        api.onResumePose(id, pos, rot, vel, spin)
      }
    }
    moved.clear()
    flash = 0.5
    state = 'live'; wound = false; speed = 0; frac = 0; acc = 0; skipTo = NaN; skipRate = 0
  }

  const api: Rewind = {
    get state() { return state },
    get clock() { return wt },
    bubbles,
    bubbleUniforms,
    timeClone,
    onPose: null, onResumePose: null, onUndoEdits: null,
    stats: { get entries() { return log.length }, get bytes() { return bytes } },
    spawnBubble(input) { return bubbles.spawn(input) },
    removeBubble(id) { return bubbles.remove(id) },
    clearBubbles() { bubbles.clear() },
    timeScaleAt(p) { return bubbles.timeScaleAt(p) },
    syncBubbles(view, realT) {
      bubbles.packUniforms(view, realT, state === 'rewinding' ? 1 : 0, bubbleUniformData)
      device.queue.writeBuffer(bubbleUniforms, 0, bubbleUniformData)
      return bubbleUniforms
    },
    drawBubbles(encoder, to, view, realT, drawOpts) {
      if (bubbles.count === 0) return
      api.syncBubbles(view, realT)
      const vw = drawOpts?.viewportSize ? Math.max(1, drawOpts.viewportSize[0]) : to.size[0]
      const vh = drawOpts?.viewportSize ? Math.max(1, drawOpts.viewportSize[1]) : to.size[1]
      const velView = drawOpts?.velocityView ?? dummyVelView
      const colView = drawOpts?.colorView ?? dummyColorView
      const hasGhost = Boolean(drawOpts?.velocityView && drawOpts?.colorView)

      bubbleViewF32[0] = view.forward[0]; bubbleViewF32[1] = view.forward[1]; bubbleViewF32[2] = view.forward[2]; bubbleViewF32[3] = view.tanHalf
      bubbleViewF32[4] = view.right[0]; bubbleViewF32[5] = view.right[1]; bubbleViewF32[6] = view.right[2]; bubbleViewF32[7] = vw / Math.max(1, vh)
      bubbleViewF32[8] = view.up[0]; bubbleViewF32[9] = view.up[1]; bubbleViewF32[10] = view.up[2]; bubbleViewF32[11] = hasGhost ? 1 : 0
      bubbleViewF32[12] = vw; bubbleViewF32[13] = vh
      bubbleViewF32[14] = vw / Math.max(1, to.size[0])
      bubbleViewF32[15] = vh / Math.max(1, to.size[1])
      device.queue.writeBuffer(bubbleViewBuf, 0, bubbleViewF32)

      if (cachedBubbleDepth !== to.depth || cachedBubbleVel !== velView || cachedBubbleCol !== colView || !cachedBubbleBind) {
        cachedBubbleDepth = to.depth
        cachedBubbleVel = velView
        cachedBubbleCol = colView
        cachedBubbleBind = device.createBindGroup({
          label: 'rewind-bubble-bg',
          layout: bubbleLayout,
          entries: [
            { binding: 0, resource: { buffer: bubbleViewBuf } },
            { binding: 1, resource: { buffer: bubbleUniforms } },
            { binding: 2, resource: to.depth },
            { binding: 3, resource: velView },
            { binding: 4, resource: colView },
            { binding: 5, resource: bubbleSampler },
          ],
        })
      }

      const pass = encoder.beginRenderPass({
        label: 'rewind time bubbles',
        colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
      })
      pass.setViewport(0, 0, vw, vh, 0, 1)
      pass.setScissorRect(0, 0, vw, vh)
      pass.setPipeline(bubblePipeline)
      pass.setBindGroup(0, cachedBubbleBind)
      pass.draw(3)
      pass.end()
    },
    record(dt, pieces, edits) {
      lastPieces = pieces; lastEdits = edits
      // (where the pieces are comes back from the mover a frame or two late: what arrives after time has stopped is
      // written down too, until it is first wound back, or it would be left out of what can be undone)
      if (state === 'frozen' && !wound) { note(1e-3, pieces, edits); return }
      if (state !== 'live' || !(dt > 0)) return
      acc += dt; wt += dt
      if (acc >= 1 / RATE) { note(acc, pieces, edits); acc = 0 }
    },
    step(realDt, keyDown, view) {
      const dt = Math.min(Math.max(realDt, 0), 0.1)
      if (keyDown && !pressed) {
        pressed = true; heldFor = 0
        if (state === 'live') { stop(view); fresh = true } else fresh = false
      } else if (!keyDown && pressed) {
        pressed = false
        // (a press that wound time back leaves it stopped; only a short press of its own lets it go)
        if (state === 'rewinding') { state = 'frozen'; speed = 0; skipTo = NaN; skipRate = 0; cue('still') }
        else if (state === 'frozen' && !fresh && !woundNow) { letGo(); cue('go') }
        woundNow = false
      }
      if (keyDown && state !== 'live') {
        heldFor += dt
        if (state === 'frozen' && heldFor > (fresh ? 0.5 : 0.22) && log.length) { state = 'rewinding'; backFor = 0; woundNow = true; wound = true; skipTo = NaN; skipRate = 0; cue('back') }
      }
      let went = 0
      if (state === 'rewinding') {
        backFor += dt
        speed = 0.6 + 2.6 * Math.min(1, backFor / 3.5) ** 1.5
        let by = speed * dt
        // (a stretch in which nothing happened is crossed smoothly over SKIP_SECS rather than snapped in one frame,
        // so billows and puffs wind back continuously instead of popping from a mature cloud to a fresh fireball)
        const top = log[log.length - 1]
        const target = top ? top.t + 0.12 : -Infinity
        if (top && wt - by > target) {
          if (skipTo !== top.t) { skipTo = top.t; skipRate = (wt - target) / SKIP_SECS }
          by = Math.min(wt - target, Math.max(by, skipRate * dt))
          wt -= by
        } else {
          skipTo = NaN; skipRate = 0
          wt -= by
        }
        while (log.length && wt <= log[log.length - 1].t - log[log.length - 1].dt) { const e = log.pop()!; bytes -= e.size; undo(e); releaseEntry(e) }
        frac = 0
        if (!log.length) { state = 'frozen'; speed = 0; skipTo = NaN; skipRate = 0; cue('still') }
        else { const e = log[log.length - 1]; if (wt < e.t) { frac = Math.min(1, (e.t - wt) / e.dt); put(e, frac) } }
        went = by
      }
      // what is seen
      const want = state === 'live' ? 0 : 1
      on += (want - on) * Math.min(1, dt * (want ? 9 : 3.5)); if (on < 0.01 && !want) on = 0
      gold += ((state === 'rewinding' ? 1 : 0) - gold) * Math.min(1, dt * 5)
      streak += ((state === 'rewinding' ? 0.5 + 0.17 * speed : 0) - streak) * Math.min(1, dt * 6); if (streak < 0.01 && state !== 'rewinding') streak = 0
      inkFor = Math.max(0, inkFor - dt)
      if (wave < 9) { wave += dt * 3.4; if (wave > 1.5) wave = 9 }
      flash = Math.max(0, flash - dt * 4)
      bubbles.step(dt)
      return { state, rate: state === 'live' ? 1 : 0, rewinding: state === 'rewinding' && log.length ? speed : 0, went, left: state === 'live' ? 0 : Math.min(1, log.length / most) }
    },
    end() { pressed = false; if (state !== 'live') { letGo(); cue('go') } },
    forget(secs = 2.5) { pressed = false; if (state !== 'live') letGo(); for (const e of log) releaseEntry(e); log = []; bytes = 0; forgetting = secs; skipTo = NaN; skipRate = 0; known.clear(); editsNow = -1; bubbles.clear(); timeClone.stopPlayback() },
    draw(encoder, to, view, time) {
      if (on <= 0.004 || !strewnOnce) return
      let bind = binds.get(to.depth)
      if (!bind) { bind = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: block } }, { binding: 1, resource: to.depth }] }); binds.set(to.depth, bind) }
      uniforms.set([view.forward[0], view.forward[1], view.forward[2], view.tanHalf, view.right[0], view.right[1], view.right[2], to.size[0] / Math.max(1, to.size[1]), view.up[0], view.up[1], view.up[2], time,
        anchor[0] - view.eye[0], anchor[1] - view.eye[1], anchor[2] - view.eye[2], on * 0.9, 1.6 + 0.3 * gold, 1.25, 0.7 - 0.25 * gold, 0])
      device.queue.writeBuffer(block, 0, uniforms)
      const pass = encoder.beginRenderPass({ label: 'rewind motes', colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }] })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bind)
      pass.setVertexBuffer(0, motes)
      pass.draw(4, MOTES)
      pass.end()
    },
    postFx(out) {
      // (the colour is drained nearly all the way to a cold silver, but what is warm keeps its own, so fire is still fire; toward old gold while it winds back)
      out.doom = on * 0.92; out.doomWarm = on > 0 ? 1 : 0; out.doomKeep = 0.15
      out.doomTint[0] = 0.4 + 0.2 * gold; out.doomTint[1] = 0.47 + 0.02 * gold; out.doomTint[2] = 0.62 - 0.32 * gold
      out.rewind = streak; out.wave = on > 0 ? wave : 9
      // (as it stops: a frame of ink and its turn-about, and a pale flash. These are a blast's to set too: time
      // writes its own over them while they last, and clears them once after)
      const ink = inkFor > 0.045 ? 1 : inkFor > 0 ? -1 : 0
      if (ink !== 0 || flash > 0) { out.ink = ink; out.white = Math.max(out.white, flash * 0.35); wroteFlash = true }
      else if (wroteFlash) { out.ink = 0; out.white = 0; wroteFlash = false }
    },
    destroy() {
      for (const b of [block, motes, bubbleUniforms, bubbleViewBuf]) {
        try { b.destroy() } catch { /* ignore */ }
      }
      for (const t of [dummyVelTex, dummyColorTex]) {
        try { t.destroy() } catch { /* ignore */ }
      }
    },
  }
  return api
}
