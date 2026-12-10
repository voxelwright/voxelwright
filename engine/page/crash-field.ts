// The crash displacement field (#584, proposal 3A): a crashed vehicle's shape as a 10 cm grid the core builds from the
// impact list `deform.ts` keeps (`DeformState.impacts`) and the wheel envelopes it keeps clear of
// (`DeformState.wheels`), drawn by `hero-mesh.ts` (`crashGrid`). Pages share the impacts, never the grid. This module owns the switch between it and the six analytic dents (`legacy`), the phone
// settings, the one call into `core.wasm` (`engine/core/src/crash_field.rs`), and the CPU's reading of the grid on
// screen (`crashGridShown`, `crashPointCpu`): wheels, picking and the engine vent move with the same grid the car is
// drawn with (#1147), and with the six dents only where the renderer draws those.

import { CRASH_IMPACT_FLOATS, CRASH_MAX_WHEELS, CRASH_WHEEL_FLOATS, deformPointCpu, type DeformState, type DeformVec3 } from './deform.ts'
import { getFineCore } from './fine-core.ts'
import { wasmPtr, wasmView } from './wasm.ts'

export type CrashMode = 'legacy' | 'field'
export const CRASH_MODES: readonly CrashMode[] = ['legacy', 'field']
export interface CrashSettings {
  /** `field` draws the grid; `legacy` the six analytic dents. A field that cannot be built falls back to the dents. */
  readonly mode: CrashMode
  /** Half the texels on each axis (a phone): about 25 kB a car instead of 155 kB. */
  readonly halfRes: boolean
  /** The fragment's wrinkle and scratch noise on compressed metal (off on a phone). */
  readonly detail: boolean
}
let settings: CrashSettings = { mode: 'field', halfRes: false, detail: true }
let revision = 0
export const crashSettings = (): CrashSettings => settings
/** Changes whenever the settings do, so a renderer knows to rebuild its grids. */
export const crashSettingsRevision = (): number => revision
export function setCrashMode(mode: string): CrashMode {
  if (!CRASH_MODES.includes(mode as CrashMode)) throw new RangeError(`crash mode must be legacy or field (got ${mode})`)
  if (settings.mode !== mode) { settings = { ...settings, mode: mode as CrashMode }; revision++ }
  return settings.mode
}
/** A phone builds half-resolution grids and draws no wrinkle or scratch noise. */
export function setCrashTier(phone: boolean): void {
  if (settings.halfRes === phone && settings.detail === !phone) return
  settings = { ...settings, halfRes: phone, detail: !phone }
  revision++
}

/** The rig (#584 stage 2, `crash_field.rs` `Field::rig`): four rigid groups (kidney low and high side, headlamp subroles
 * 1 and 2) of centre and half extent, then the hood (hinge along, front along, lateral low, lateral high, top, axis
 * code), then the front fenders' rear edge along and the doors' rear edge along (NaN for none), all in the field's fine
 * cells. Out: `CRASH_RIG_OUT_FLOATS`, the hero shader's `rig: array<vec4f, 24>`. Held against the core by
 * `test/ffi-abi.mjs`. */
export const CRASH_RIG_GROUPS = 4
export const CRASH_RIG_GROUP_IN = 6
export const CRASH_RIG_IN_FLOATS = CRASH_RIG_GROUPS * CRASH_RIG_GROUP_IN + 8
export const CRASH_RIG_OUT_FLOATS = 96

interface CrashCore {
  readonly memory: WebAssembly.Memory
  crash_field_impacts_room(count: number): number
  crash_field_wheels_room(count: number): number
  crash_field_build(bx: number, by: number, bz: number, per: number, minX: number, minY: number, minZ: number,
    maxX: number, maxY: number, maxZ: number, halfRes: number, count: number, wheelCount: number): number
  crash_field_out_ptr(): number
  crash_field_dim(axis: number): number
  crash_field_rig_room?(): number
  crash_field_rig?(): number
}
function crashCore(): CrashCore | null {
  // `main.ts` registers (and on a new device re-registers) its core with fine-core; read it fresh every build.
  const core = getFineCore() as unknown as Partial<CrashCore> | null
  return core && typeof core.crash_field_build === 'function' && typeof core.crash_field_impacts_room === 'function'
    && typeof core.crash_field_wheels_room === 'function'
    && typeof core.crash_field_out_ptr === 'function' && typeof core.crash_field_dim === 'function' ? core as CrashCore : null
}

export interface CrashBuild {
  /** Texels on each axis. */
  readonly dims: readonly [number, number, number]
  /** Fine cells of the struck mesh from one texel centre to the next. */
  readonly texel: number
  /** `(dx, dy, dz, strain)` half floats, x fastest. A view on the core's memory: valid only until the next core call. */
  readonly view: Uint16Array<ArrayBuffer>
  /** The rig for the `rig` input given (a copy), or null when none was given or the core has no rig. */
  readonly rig: Float32Array<ArrayBuffer> | null
}
/** One build: how many impacts, the grid it made (null when refused) and why it was refused. */
export interface CrashBuildRecord { readonly halfRes: boolean; readonly impacts: number; readonly dims: readonly number[] | null; readonly failed: string | null }
let last: CrashBuildRecord | null = null
/** The settings now and the last build (made under whatever settings held then), for the workbench and checks. */
export const crashFieldStatus = (): { mode: CrashMode; halfRes: boolean; impacts: number; last: CrashBuildRecord | null } =>
  ({ mode: settings.mode, halfRes: settings.halfRes, impacts: last?.impacts ?? 0, last })

/** Builds `state`'s grid in the core. Null when there is nothing to build or the core refused it (the caller draws the
 * dents instead). Upload `view` before anything else calls the core. `rig` (`CRASH_RIG_IN_FLOATS`, the field's fine
 * cells) asks for the rigid parts, hood and seams read from the same grid. */
export function buildCrashField(state: DeformState, halfRes: boolean, rig?: ArrayLike<number> | null): CrashBuild | null {
  const count = state.impactCount ?? 0, impacts = state.impacts, size = state.fineSize, per = state.per ?? 0
  const fail = (why: string) => { last = { halfRes, impacts: count, dims: null, failed: why }; return null }
  if (!count || !impacts || !size || !(per > 0)) return null
  const core = crashCore()
  if (!core) return fail('core.wasm has no crash_field exports')
  const room = core.crash_field_impacts_room(count)
  if (!room) return fail(`${count} impacts is more than the core takes`)
  wasmView(Float32Array, core.memory, room, count * CRASH_IMPACT_FLOATS).set(impacts.subarray(0, count * CRASH_IMPACT_FLOATS))
  // The tyres the crushed skin keeps clear of (none on a vehicle with no carved wheels: only the cabin clamps then).
  const wheelCount = Math.min(state.wheelCount ?? 0, CRASH_MAX_WHEELS), wheels = state.wheels
  const wheelRoom = core.crash_field_wheels_room(wheels ? wheelCount : 0)
  if (!wheelRoom) return fail('the core has no room for the wheels')
  if (wheels && wheelCount) wasmView(Float32Array, core.memory, wheelRoom, wheelCount * CRASH_WHEEL_FLOATS).set(wheels.subarray(0, wheelCount * CRASH_WHEEL_FLOATS))
  const c = state.cabin
  const texels = core.crash_field_build(Math.ceil(size[0] / per), Math.ceil(size[1] / per), Math.ceil(size[2] / per), per,
    c[0], c[1], c[2], c[3], c[4], c[5], Number(halfRes), count, wheels ? wheelCount : 0)
  if (!texels) return fail('the core refused the impacts')
  // The rig reads the field just built; it may grow the memory, so it runs before the field's view is taken.
  let rigOut: Float32Array<ArrayBuffer> | null = null
  if (rig && rig.length === CRASH_RIG_IN_FLOATS && core.crash_field_rig_room && core.crash_field_rig) {
    const at = core.crash_field_rig_room()
    wasmView(Float32Array, core.memory, at, CRASH_RIG_IN_FLOATS).set(rig)
    const ptr = core.crash_field_rig()
    if (ptr) rigOut = wasmView(Float32Array, core.memory, ptr, CRASH_RIG_OUT_FLOATS).slice()
  }
  const dims = [core.crash_field_dim(0), core.crash_field_dim(1), core.crash_field_dim(2)] as const
  // Call the export, then read `memory.buffer` (it moves when the memory grows).
  const out = wasmPtr(core.crash_field_out_ptr())
  const view = new Uint16Array(core.memory.buffer, out, texels * 4)
  last = { halfRes, impacts: count, dims, failed: null }
  return { dims, texel: per * (halfRes ? 2 : 1), view, rig: rigOut }
}

/** The grid a renderer last uploaded for a state (#1147): a copy of the half floats, so the CPU reads exactly what is
 * on screen, a revision behind while a rebuild waits (`CRASH_FIELD_GAP`) just as the picture is. */
export interface CrashGridShown {
  /** `DeformState.revision` the grid was built from. */
  readonly revision: number
  readonly dims: readonly [number, number, number]
  /** Fine cells from one texel centre to the next. */
  readonly texel: number
  /** `(dx, dy, dz, strain)` half floats, x fastest, as uploaded. */
  readonly grid: Uint16Array<ArrayBuffer>
  /** The rig the renderer bound with it (`CRASH_RIG_OUT_FLOATS`), or null for none. */
  readonly rig: Float32Array<ArrayBuffer> | null
}
const shown = new WeakMap<DeformState, CrashGridShown>()
/** The renderer's upload site calls this with each grid it builds, copied before anything else calls the core. It
 * returns the copy, which the renderer hands back to `hideCrashGrid`. */
export function showCrashGrid(state: DeformState, built: CrashBuild): CrashGridShown {
  const g = { revision: state.revision, dims: [built.dims[0], built.dims[1], built.dims[2]] as const, texel: built.texel, grid: built.view.slice(), rig: built.rig }
  shown.set(state, g)
  return g
}
/** The renderer dropped its grid `g` for a state, or the core refused a rebuild of it: the CPU reads the dents again,
 * unless another renderer (a replacement after a lost device) has shown a newer grid since. */
export function hideCrashGrid(state: DeformState, g: CrashGridShown | null): void {
  if (g && shown.get(state) === g) shown.delete(state)
}
/** The grid drawn for `state`, under the renderer's own rule (`hero-mesh.ts` `crashGridFor` and the shader's
 * `crashActive`): field mode, some impacts, and a grid built more than one texel wide. Undefined means the renderer
 * draws the six dents. */
export function crashGridShown(state: DeformState | undefined): CrashGridShown | undefined {
  if (!state || !(state.impactCount ?? 0) || settings.mode !== 'field') return undefined
  const g = shown.get(state)
  return g && g.dims[0] > 1 ? g : undefined
}

const halfTable = new Float32Array(1 << 16)
for (let h = 0; h < halfTable.length; h++) {
  const e = (h >> 10) & 31, f = h & 1023, sign = h & 0x8000 ? -1 : 1
  halfTable[h] = e === 0 ? sign * f * 2 ** -24 : e === 31 ? (f ? NaN : sign * Infinity) : sign * (1 + f / 1024) * 2 ** (e - 15)
}
/** The grid's trilinear `(dx, dy, dz, strain)` at a fine-cell point, as the hero shader's `crashAt` samples it (texel
 * centres at `(i + 0.5) * texel`, clamped to the edge), into `out`. */
export function sampleCrashGrid(g: CrashGridShown, p: ArrayLike<number>, out: Float64Array | number[] = [0, 0, 0, 0]): Float64Array | number[] {
  const [nx, ny, nz] = g.dims
  const qx = Math.min(Math.max(p[0] / g.texel - 0.5, 0), nx - 1), qy = Math.min(Math.max(p[1] / g.texel - 0.5, 0), ny - 1), qz = Math.min(Math.max(p[2] / g.texel - 0.5, 0), nz - 1)
  const x0 = Math.floor(qx), y0 = Math.floor(qy), z0 = Math.floor(qz)
  const x1 = Math.min(x0 + 1, nx - 1), y1 = Math.min(y0 + 1, ny - 1), z1 = Math.min(z0 + 1, nz - 1)
  const fx = qx - x0, fy = qy - y0, fz = qz - z0
  out[0] = out[1] = out[2] = out[3] = 0
  for (let c = 0; c < 8; c++) {
    const w = (c & 1 ? fx : 1 - fx) * (c & 2 ? fy : 1 - fy) * (c & 4 ? fz : 1 - fz)
    if (w === 0) continue
    const k = (((c & 4 ? z1 : z0) * ny + (c & 2 ? y1 : y0)) * nx + (c & 1 ? x1 : x0)) * 4
    for (let a = 0; a < 4; a++) out[a] += w * halfTable[g.grid[k + a]]
  }
  return out
}
/** How the CPU moved its crash points since the page loaded: by the grid, or by the six dents (`test/crash-cpu.mjs`). */
export const crashCpuCounts = { field: 0, dents: 0 }
const scratch = [0, 0, 0, 0]
/** Where a fine-cell rest point of `state`'s vehicle is drawn, without the hero rig's part rules (wheels, the engine
 * vent): the grid on screen when there is one, else the six dents, as the renderer chooses. `norm` is the dents'
 * bent normal, or `n` unchanged under the grid. */
export function crashPointCpu(state: DeformState | undefined, p: DeformVec3, n: DeformVec3): { pos: [number, number, number]; norm: [number, number, number] } {
  const g = crashGridShown(state)
  if (g) {
    crashCpuCounts.field++
    const d = sampleCrashGrid(g, p, scratch)
    return { pos: [p[0] + d[0], p[1] + d[1], p[2] + d[2]], norm: [n[0], n[1], n[2]] }
  }
  if (state?.dentCount) crashCpuCounts.dents++
  return deformPointCpu(p, n, state)
}
