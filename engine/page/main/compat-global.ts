// Thin, documented compatibility adapter for legacy Studio (`studio/agent-bridge.ts`),
// engine plugins (`plugins.ts`), and QA test harnesses (`engine/test/*`) (#1506, Wave 3C).
//
// Core engine and game subsystems communicate exclusively through `EngineContext<GameServices>`
// and typed plugin hooks — never via `globalThis.engine`. This adapter mirrors a single,
// non-overwritten facade object onto `globalThis.engine` strictly for external tooling.

export interface CompatHarness {
  /** Underlying facade object exposed on `globalThis.engine` while mounted. */
  readonly target: Record<string, unknown>
  /** Whether the facade is currently mounted on `globalThis.engine`. */
  readonly mounted: boolean
  /** Mounts the facade once onto `globalThis.engine` (no-op if already mounted). */
  mount(): void
  /** Detaches the facade from `globalThis.engine` if it is still the active instance. */
  detach(): void
  /** Assigns plain data/function properties onto the facade (never replaces the object reference). */
  attach(entries: Record<string, unknown>): void
  /** Copies property descriptors (including getters/setters) onto the facade. */
  define(descriptorsSource: object): void
  /** Defines a single configurable/enumerable property descriptor on the facade. */
  defineProp(key: string, descriptor: PropertyDescriptor): void
}

/**
 * Creates a single-owner compatibility facade for `globalThis.engine`.
 * Never replaces the facade reference mid-boot, avoiding split-brain references across
 * Tier 1 boot, Tier 2 hydration, and WebGPU `device.lost` recovery.
 */
export function createCompatHarness(): CompatHarness {
  const target: Record<string, unknown> = {}
  let mounted = false

  const mount = (): void => {
    if (mounted) return
    mounted = true
    ;(globalThis as { engine?: Record<string, unknown> }).engine = target
  }

  const detach = (): void => {
    if (!mounted) return
    mounted = false
    const g = globalThis as { engine?: Record<string, unknown> }
    if (g.engine === target) {
      delete g.engine
    }
  }

  const attach = (entries: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(entries)) {
      Object.defineProperty(target, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
  }

  const define = (descriptorsSource: object): void => {
    Object.defineProperties(target, Object.getOwnPropertyDescriptors(descriptorsSource))
  }

  const defineProp = (key: string, descriptor: PropertyDescriptor): void => {
    Object.defineProperty(target, key, descriptor)
  }

  return {
    target,
    get mounted() {
      return mounted
    },
    mount,
    detach,
    attach,
    define,
    defineProp,
  }
}
