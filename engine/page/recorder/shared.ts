// Shared types, pure formatting/geometry helpers, and atomic hook-installation rollback for recorder probes (#1686).
import type { AnomalyKind, GeoRef, RecorderDeps, Severity } from '../recorder.ts'

export const r1 = (n: number): number => Math.round(n * 10) / 10
export const r2 = (n: number): number => Math.round(n * 100) / 100
export const r3 = (n: number): number => Math.round(n * 1000) / 1000

export const strOf = (v: unknown, max: number): string | undefined =>
  (typeof v === 'string' && v ? v.slice(0, max) : undefined)

/** Solid architectural materials from engine/core/src/kinds.rs (BRICK=8, PLASTER=9, WOOD=10, GLASS=11, STEEL=12, ROOFING=14, LAMP=15). */
export const BUILDING_MATERIALS: ReadonlySet<number> = new Set([8, 9, 10, 11, 12, 14, 15])
export const MAT_WATER = 5
export const MAT_LEAVES = 13
/** Non-air, non-water, non-foliage voxel check (`kinds.rs`: WATER=5, LEAVES=13, #395). */
export const isSolidMat = (m: number): boolean => m !== 0 && m !== MAT_WATER && m !== MAT_LEAVES

/** Gameplay keys polled for black-box replay. Only keys already owned/yielded in keys.ts or non-letter controls. */
export const TRACKED_KEYS = [
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyC', 'KeyE', 'KeyF', 'KeyG', 'KeyH', 'KeyB', 'KeyV', 'KeyR', 'KeyQ', 'KeyX',
  'Space', 'ShiftLeft', 'ShiftRight', 'ControlLeft',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
] as const

export const MOVE_KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'] as const

export const DELIBERATE_MOVE_EVENTS: ReadonlySet<string> = new Set([
  'summon', 'mount', 'dismount', 'teleport', 'visit', 'district', 'district_jump', 'reset',
])
export const BLAST_LATENCY_EVENT = 'blast_latency' as const

export function cellToGeo(
  cell: readonly [number, number, number],
  deps: Pick<RecorderDeps, 'bay' | 'projectCell'>,
  street?: string,
): GeoRef {
  const c: [number, number, number] = [Math.round(cell[0]), Math.round(cell[1]), Math.round(cell[2])]
  const out: GeoRef = { cell: c }
  if (deps.bay && deps.projectCell) Object.assign(out, deps.projectCell(c[0], c[2]))
  if (street) out.street = street
  return out
}

export type PushEventFn = (kind: string, data?: Record<string, unknown>) => void
export type PushCrashEventFn = (kind: string, data?: Record<string, unknown>) => void
export type PushAnomalyFn = (
  kind: AnomalyKind,
  severity: Severity,
  summary: string,
  detail: Record<string, unknown>,
  whereCell?: readonly [number, number, number],
  cooldownKey?: string,
  cooldownMs?: number,
) => boolean

/** Minimal EventTarget surface for browser/test target injection. */
export interface EventTargetLike {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void
}

/** Independently attachable and disposable recorder probe with explicit hook ownership (#1686). */
export interface RecorderProbe {
  readonly name: string
  readonly attached: boolean
  /** Installs all hooks owned by this probe. Idempotent when already attached; rolls back partially installed hooks on error. */
  attach(): void
  /** Removes all hooks, listeners, timers, DOM probes, and locks owned by this probe and restores originals. Idempotent. */
  dispose(): void
  /** Resets per-session tracking state without detaching hooks. */
  clear?(): void
}

/**
 * Runs a list of hook installers atomically: if any installer throws, every previously installed hook's cleanup
 * callback runs immediately in reverse order before rethrowing the original error.
 */
export function installHooksAtomic(installers: readonly (() => () => void)[]): () => void {
  const cleanups: (() => void)[] = []
  try {
    for (let i = 0; i < installers.length; i++) {
      cleanups.push(installers[i]())
    }
  } catch (err) {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try { cleanups[i]() } catch { /* rollback must continue cleaning remaining hooks */ }
    }
    throw err
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try { cleanups[i]() } catch { /* dispose must restore every remaining hook */ }
    }
    cleanups.length = 0
  }
}

/** Registers a DOM/window event listener and returns a cleanup callback that removes that exact listener. */
export function listenHook(
  target: EventTargetLike,
  type: string,
  listener: EventListener,
): () => void {
  target.addEventListener(type, listener)
  return () => {
    target.removeEventListener(type, listener)
  }
}
