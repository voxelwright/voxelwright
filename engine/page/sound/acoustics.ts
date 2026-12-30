// Real-time voxel-raytraced acoustics bridge (#601): zero-allocation TypeScript adapter over the
// Rust/Wasm `acoustics.rs` solver (`acoustics_probe_room` / `acoustics_probe_path`).
//
// Reads compact `f32` result buffers from Wasm linear memory (always reading `core.memory.buffer`
// AFTER each Wasm call, per `rust-wasm-core` memory-detachment rules) and maps room signatures and
// source-to-listener occlusion/breach diffraction onto `dsp.ts` (`SET` / `ACOUSTIC`) and `sound.ts`.

import { ACOUSTIC, SET } from './dsp.ts'

/** Float count of the Rust `RoomSignature` zero-copy buffer (`acoustics_room_len()`). */
export const ROOM_FLOATS = 20
/** Float count of the Rust `PathSignature` zero-copy buffer (`acoustics_path_len()`). */
export const PATH_FLOATS = 8

/** Minimal Wasm core export surface needed by the voxel acoustics bridge. */
import type { CoreSubset } from '../core-abi.d.ts'

export type AcousticsCore = CoreSubset<
  | 'acoustics_room_ptr' | 'acoustics_room_len' | 'acoustics_probe_room'
  | 'acoustics_path_ptr' | 'acoustics_path_len' | 'acoustics_probe_path'
>
  /** The same in steps, over several frames; a core rolled back live may lack them. */
  & Partial<CoreSubset<'acoustics_room_begin' | 'acoustics_room_step' | 'acoustics_path_begin' | 'acoustics_path_step'>>

/** One spatialized early-reflection delay tap produced by the listener room probe. */
export interface EarlyReflectionTap {
  delay: number
  gain: number
  pan: number
}

/** Listener acoustic room signature derived from 32–64 voxel rays. */
export interface RoomAcoustics {
  enclosure: number
  meanFreePath: number
  rt60: number
  hfDamping: number
  wetGain: number
  erGain: number
  avgAbsorption: number
  slapEcho: number
  taps: readonly [EarlyReflectionTap, EarlyReflectionTap, EarlyReflectionTap, EarlyReflectionTap]
  /** 20-float raw snapshot matching `Synth.acoustics(...)` / Rust `RoomSignature` layout. */
  raw: Float32Array
}

/** Source-to-listener voxel occlusion, transmission, and doorway/breach diffraction result. */
export interface PathAcoustics {
  transmission: number
  occlusion: number
  diffraction: number
  cutoffHz: number
  directTransmission: number
  apparentDir: readonly [number, number, number]
}

/** A search for the way from a sound to the ear that is made over several frames: `path` is what is known so far. */
export interface PathSearch {
  readonly path: PathAcoustics
  readonly done: boolean
  step(): void
}

/** Optional live voxel-acoustics provider passed to `sound()` or `hearing()`. */
export interface AcousticProbe {
  probeRoom(eye: readonly [number, number, number], yaw: number, opts?: { rays?: number; maxDist?: number }): RoomAcoustics
  probePath(source: readonly [number, number, number], listener: readonly [number, number, number], maxDist?: number): PathAcoustics
  /**
   * The look `probeRoom` takes, cast over several frames: call what it gives once a frame until it answers. Beginning
   * another drops this one.
   */
  lookRoom?(eye: readonly [number, number, number], yaw: number): () => RoomAcoustics | null
  /** The search `probePath` makes, over several frames (kept-paths.ts). Beginning another drops this one. */
  searchPath?(source: readonly [number, number, number], listener: readonly [number, number, number], maxDist?: number): PathSearch
}

/** Rays of a look at the room and openings of a search for a way that are tried in one frame (4 rays keeps canyon room slices under 0.5 ms, #2855). */
const RAYS_A_FRAME = 4, OPENINGS_A_FRAME = 8

/** Base spatialization result returned by `Sound.hear()`. */
export interface HearBase {
  gain: number
  pan: number
  lp: number
  late: number
  far: number
}

/** Spatialization result enriched with voxel occlusion and doorway/breach diffraction. */
export interface HearAcoustic extends HearBase {
  transmission: number
  occlusion: number
  diffraction: number
}

/** Creates an open-air `RoomAcoustics` record with reusable typed storage. */
export function openAirRoom(): RoomAcoustics {
  const raw = new Float32Array(ROOM_FLOATS)
  raw.set([0, 32, 0.18, 0.45, 0.05, 0, 0.95, 0, 0.018, 0, -0.7, 0.029, 0, 0.7, 0.043, 0, -0.35, 0.061, 0, 0.35])
  return {
    enclosure: 0,
    meanFreePath: 32,
    rt60: 0.18,
    hfDamping: 0.45,
    wetGain: 0.05,
    erGain: 0,
    avgAbsorption: 0.95,
    slapEcho: 0,
    taps: [
      { delay: 0.018, gain: 0, pan: -0.7 },
      { delay: 0.029, gain: 0, pan: 0.7 },
      { delay: 0.043, gain: 0, pan: -0.35 },
      { delay: 0.061, gain: 0, pan: 0.35 },
    ],
    raw,
  }
}

/**
 * Wraps a loaded `core.wasm` instance in a zero-allocation `AcousticProbe`.
 *
 * Reuses pre-allocated JS result containers and copies out of Wasm linear memory right after each
 * call so no typed-array view ever outlives a `WebAssembly.Memory.grow()`.
 */
export function createWasmAcoustics(
  core: AcousticsCore,
  defaults: { rays?: number; maxDist?: number } = {},
): AcousticProbe {
  const defaultRays = Math.max(32, Math.min(64, Math.round(defaults.rays ?? 48)))
  const defaultMaxDist = Math.max(40, Math.min(640, defaults.maxDist ?? 320))
  const room = openAirRoom()
  const dir: [number, number, number] = [0, 0, -1]
  const path: PathAcoustics = {
    transmission: 1,
    occlusion: 0,
    diffraction: 0,
    cutoffHz: 20000,
    directTransmission: 1,
    apparentDir: dir,
  }

  // `core.memory.buffer` is read strictly AFTER each Wasm call: memory may have grown.
  const readRoom = () => {
    const view = new Float32Array(core.memory.buffer, core.acoustics_room_ptr(), ROOM_FLOATS)
    room.raw.set(view)
    room.enclosure = view[0]
    room.meanFreePath = view[1]
    room.rt60 = view[2]
    room.hfDamping = view[3]
    room.wetGain = view[4]
    room.erGain = view[5]
    room.avgAbsorption = view[6]
    room.slapEcho = view[7]
    for (let k = 0; k < 4; k++) {
      const base = 8 + k * 3
      const t = room.taps[k] as EarlyReflectionTap
      t.delay = view[base]
      t.gain = view[base + 1]
      t.pan = view[base + 2]
    }
    return room
  }
  const readPath = () => {
    const view = new Float32Array(core.memory.buffer, core.acoustics_path_ptr(), PATH_FLOATS)
    path.transmission = view[0]
    path.occlusion = view[1]
    path.diffraction = view[2]
    path.cutoffHz = view[3]
    path.directTransmission = view[4]
    dir[0] = view[5]
    dir[1] = view[6]
    dir[2] = view[7]
    return path
  }

  const probe: Required<AcousticProbe> = {
    probeRoom(eye, yaw, opts) {
      const rays = opts?.rays !== undefined ? Math.max(32, Math.min(64, Math.round(opts.rays))) : defaultRays
      const maxDist = opts?.maxDist !== undefined ? opts.maxDist : defaultMaxDist
      const n = core.acoustics_probe_room(eye[0], eye[1], eye[2], yaw, rays, maxDist)
      return n >= ROOM_FLOATS ? readRoom() : room
    },

    probePath(source, listener, maxDist = 1200) {
      const n = core.acoustics_probe_path(source[0], source[1], source[2], listener[0], listener[1], listener[2], maxDist)
      return n >= PATH_FLOATS ? readPath() : path
    },

    // A core rolled back live may be from before the steps: it answers whole, as it did.
    lookRoom(eye, yaw) {
      if (!core.acoustics_room_begin || !core.acoustics_room_step) { const whole = probe.probeRoom(eye, yaw); return () => whole }
      core.acoustics_room_begin(eye[0], eye[1], eye[2], yaw, defaultRays, defaultMaxDist)
      return () => (core.acoustics_room_step?.(RAYS_A_FRAME) ?? 1 ? readRoom() : null)
    },

    searchPath(source, listener, maxDist = 1200) {
      if (!core.acoustics_path_begin || !core.acoustics_path_step) return { path: probe.probePath(source, listener, maxDist), done: true, step() {} }
      let done = !!core.acoustics_path_begin(source[0], source[1], source[2], listener[0], listener[1], listener[2], maxDist)
      readPath()
      return {
        path,
        get done() { return done },
        step() { if (!done) { done = !!(core.acoustics_path_step?.(OPENINGS_A_FRAME) ?? 1); readPath() } },
      }
    },
  }
  return probe
}

/** The probe of this core, or null where it was built without `acoustics.rs`. */
export function acousticsOf(core: Partial<AcousticsCore>, phone = false): AcousticProbe | null {
  const has = core.memory && [
    core.acoustics_room_ptr, core.acoustics_room_len, core.acoustics_probe_room,
    core.acoustics_path_ptr, core.acoustics_path_len, core.acoustics_probe_path,
  ].every((f) => typeof f === 'function')
  return has ? createWasmAcoustics(core as AcousticsCore, { rays: phone ? 32 : 48, maxDist: 320 }) : null
}

/**
 * Applies a probed `RoomAcoustics` signature to `dsp.ts` via `set(which, value)`.
 *
 * Underwater suppresses dry room reflections into a dark muffled bed; inside a vehicle cabin trims
 * exterior reverb width while preserving tight cabin acoustics.
 */
export function applyRoomAcoustics(
  set: (which: number, value: number) => void,
  room: RoomAcoustics,
  opts: { under?: boolean; cabin?: boolean } = {},
): void {
  const under = !!opts.under
  const cabin = !under && !!opts.cabin
  const rt60 = under ? 0.35 : cabin ? Math.min(room.rt60, 0.55) : room.rt60
  const wetGain = under ? 0.08 : cabin ? Math.min(room.wetGain, 0.22) : room.wetGain
  const erGain = under ? 0 : cabin ? room.erGain * 0.25 : room.erGain
  const damp = under ? 0.88 : cabin ? Math.max(room.hfDamping, 0.62) : room.hfDamping
  set(SET.roomTime, rt60)
  set(SET.roomGain, wetGain)
  set(ACOUSTIC.roomDamp, damp)
  set(ACOUSTIC.erGain, erGain)
  set(ACOUSTIC.erDamp, damp)
  set(ACOUSTIC.enclosure, under ? 1 : room.enclosure)
  const t0 = room.taps[0], t1 = room.taps[1], t2 = room.taps[2], t3 = room.taps[3]
  set(ACOUSTIC.erDelay0, t0.delay); set(ACOUSTIC.erGain0, t0.gain); set(ACOUSTIC.erPan0, t0.pan)
  set(ACOUSTIC.erDelay1, t1.delay); set(ACOUSTIC.erGain1, t1.gain); set(ACOUSTIC.erPan1, t1.pan)
  set(ACOUSTIC.erDelay2, t2.delay); set(ACOUSTIC.erGain2, t2.gain); set(ACOUSTIC.erPan2, t2.pan)
  set(ACOUSTIC.erDelay3, t3.delay); set(ACOUSTIC.erGain3, t3.gain); set(ACOUSTIC.erPan3, t3.pan)
}

/**
 * Combines base distance spatialization (`Sound.hear`) with a voxel `PathAcoustics` query:
 * scales loudness by wall/breach transmission, tightens low-pass cutoff behind masonry, and pulls
 * stereo panning toward the open doorway or blasted breach when diffraction dominates.
 */
export function applyPathToHear(
  base: HearBase,
  path: PathAcoustics,
  earRight: readonly [number, number],
): HearAcoustic {
  const trans = Math.max(0, Math.min(1, path.transmission))
  const gain = base.gain * trans
  const lp = Math.max(180, Math.min(base.lp, path.cutoffHz))
  let pan = base.pan
  if (path.diffraction > 0.08 && base.far > 0.5) {
    const ad = path.apparentDir
    const flat = Math.hypot(ad[0], ad[2]) || 1
    const portalPan = ((ad[0] * earRight[0] + ad[2] * earRight[1]) / flat) * Math.min(1, base.far / 1.5) * 0.9
    const w = Math.min(1, path.diffraction * 1.35)
    pan = pan * (1 - w) + portalPan * w
  }
  return {
    gain,
    pan,
    lp,
    late: base.late,
    far: base.far,
    transmission: trans,
    occlusion: path.occlusion,
    diffraction: path.diffraction,
  }
}
