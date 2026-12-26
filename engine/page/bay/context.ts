import type { CoreSubset } from '../core-abi.d.ts'
import { releaseBuffer } from '../wasm.ts'

/**
 * What a world the page server keeps says of its ground (#526, serve.mjs `--release`): the release it holds (its
 * digest, sf/release.md), where the page reads its pointer, and where one arrives; or `release: null`, the generated
 * town. Its process (world.mjs) holds the same tiles as every core of a page in it, from the same pin.
 */
export interface Ground { core?: string; release: string | null; pointer: string | null; arrive: { at: [number, number, number]; yaw: number; pitch: number } | null }

export type Core = CoreSubset<
  | 'bay_room' | 'bay_load' | 'bay_load_staged' | 'bay_marks' | 'bay_begin'
  | 'bay_drop' | 'bay_hero' | 'bay_landmarks',
  'bay_cook' | 'bay_cooked' | 'bay_kerbs' | 'bay_bridges' | 'bay_trim_lean'
  | 'world_landmark_load' | 'world_landmark_load_min_step' | 'world_landmark_min_step' | 'world_landmark_evict'
  | 'world_tunnel_load' | 'world_rules_load' | 'bay_house_cache_budget'
>

/** A level of the tiles: `size` cells a side, with a ground sample every `gstep`. */
export interface Level { size: number; gstep: number }
// Nothing baked on this machine: every tile is the planet's.
export const LEVELS: Level[] = [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }]

/** The landmarks a Bay world has (sf/heroes.json, embedded in LOCAL.bay or copied beside the tiles as heroes.json): where each stands. */
export interface Landmark { name: string; sort: number; at: [number, number]; toward: [number, number]; foot: number; /** `night`: only its light by night is by rule (heroes.rs `night`); its shape is the map's building. */ only?: 'night' }

// A page, worker or world process owns one stream. These can change after startup
// when the server calls hold() or the page selects a different device budget.
export interface StreamContext {
  readonly owns: boolean
  readonly ON: boolean
  readonly STREAM: boolean
  readonly DEVICE: 'phone' | 'desktop'
  readonly WORLD: Ground | null
  readonly CATENARY_WIRES_ON: boolean
  readonly WASM_SHARED_QUERY: string
  readonly SQUARES: readonly string[]
  readonly FRAME: string
  readonly BASE: string
  readonly HOLD: { keep: number[]; pageKeep: number[]; bytes: number }
}

export type TileBuffer = ArrayBuffer | SharedArrayBuffer
export const canShareBuffer = (): boolean =>
  globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer === 'function'
/** Moves an immutable `ArrayBuffer` into a `SharedArrayBuffer` when `crossOriginIsolated` so workers read it zero-copy. */
export function toShared(buf: ArrayBuffer | null): TileBuffer | null {
  if (!buf || !buf.byteLength || !canShareBuffer()) return buf
  const sab = new SharedArrayBuffer(buf.byteLength)
  new Uint8Array(sab).set(new Uint8Array(buf))
  releaseBuffer(buf)
  return sab
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((v) => v.toString(16).padStart(2, '0')).join('')
export const digest = async (b: ArrayBuffer): Promise<string | null> => (globalThis.crypto?.subtle ? hex(await crypto.subtle.digest('SHA-256', b)) : null)

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Detach just this caller, leaving a shared compile or tile fetch alive. */
export function untilCancelled<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}
