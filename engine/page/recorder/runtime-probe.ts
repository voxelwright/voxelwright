// Runtime interception probe (#1686): owns the ref-counted `console.error` wrapper and window runtime/crash listeners.
// Restores exact original `console.error` when the last listener detaches, and rolls back atomically on partial install failure.
import {
  installHooksAtomic,
  listenHook,
  type EventTargetLike,
  type PushAnomalyFn,
  type PushEventFn,
  type RecorderProbe,
} from './shared.ts'

export interface ConsoleErrorTarget {
  error: (...args: unknown[]) => void
}

type ConsoleErrorListener = (message: string, isWebGpu: boolean, stack?: string) => void

interface ConsoleHookState {
  readonly orig: (...args: unknown[]) => void
  readonly hadOwnProp: boolean
  readonly origDesc: PropertyDescriptor | undefined
  readonly wrapper: (...args: unknown[]) => void
  readonly listeners: Set<ConsoleErrorListener>
  inHook: boolean
}

const consoleHooks = new WeakMap<ConsoleErrorTarget, ConsoleHookState>()

/** Formats a `console.error` argument into text, preserving Error stack frames (#392). */
export function formatConsoleArg(arg: unknown): string {
  if (typeof arg === 'string') return arg
  if (arg instanceof Error) {
    const head = arg.message || arg.name
    if (arg.stack) {
      const stack = arg.stack.trim()
      return stack.includes(head) ? stack : `${head}\n${stack}`
    }
    return head
  }
  if (arg === null || arg === undefined) return String(arg)
  if (typeof arg === 'object') {
    try { return JSON.stringify(arg).slice(0, 200) } catch { return String(arg) }
  }
  return String(arg)
}

function attachConsoleErrorListener(
  target: ConsoleErrorTarget,
  listener: ConsoleErrorListener,
): () => void {
  let state = consoleHooks.get(target)
  if (!state) {
    if (typeof target.error !== 'function') return () => {}
    const orig = target.error
    const hadOwnProp = Object.prototype.hasOwnProperty.call(target, 'error')
    const origDesc = hadOwnProp ? Object.getOwnPropertyDescriptor(target, 'error') : undefined
    const listeners = new Set<ConsoleErrorListener>()
    const nextState: ConsoleHookState = {
      orig,
      hadOwnProp,
      origDesc,
      listeners,
      inHook: false,
      wrapper: function (this: unknown, ...args: unknown[]) {
        orig.apply(target, args)
        if (nextState.inHook || nextState.listeners.size === 0) return
        nextState.inHook = true
        try {
          let stack: string | undefined
          for (let i = 0; i < args.length; i++) {
            const a = args[i]
            if (a instanceof Error && a.stack) {
              stack = a.stack.slice(0, 2400)
              break
            }
          }
          const msg = args.map(formatConsoleArg).join(' ').slice(0, 500)
          if (msg) {
            const isWebGpu = /webgpu|gpuvalidation|wgsl|device was lost|gpubuffer|gputexture|gpudevice/i.test(msg)
            for (const fn of nextState.listeners) {
              try { fn(msg, isWebGpu, stack) } catch { /* never break caller */ }
            }
          }
        } finally {
          nextState.inHook = false
        }
      },
    }
    // Install wrapper before caching so a non-writable `console.error` throws cleanly without corrupting state.
    target.error = nextState.wrapper
    consoleHooks.set(target, nextState)
    state = nextState
  }

  state.listeners.add(listener)
  let removed = false
  return () => {
    if (removed) return
    removed = true
    const current = consoleHooks.get(target)
    if (!current) return
    current.listeners.delete(listener)
    if (current.listeners.size === 0) {
      consoleHooks.delete(target)
      if (target.error === current.wrapper) {
        if (current.hadOwnProp && current.origDesc) {
          try {
            Object.defineProperty(target, 'error', current.origDesc)
          } catch {
            target.error = current.orig
          }
        } else if (!current.hadOwnProp) {
          try {
            delete (target as Partial<ConsoleErrorTarget>).error
          } catch {
            target.error = current.orig
          }
        } else {
          target.error = current.orig
        }
      }
    }
  }
}

export interface RuntimeProbeOptions {
  isEnabled: () => boolean
  playerCell: () => [number, number, number]
  pushEvent: PushEventFn
  pushAnomaly: PushAnomalyFn
  /** Optional target injection for deterministic unit tests (defaults to global `console` & `window`). */
  consoleTarget?: ConsoleErrorTarget | null
  windowTarget?: EventTargetLike | null
}

export interface RuntimeProbe extends RecorderProbe {
  readonly crashes: number
  readonly nearMisses: number
  recordCrash(): void
  clear(): void
}

export function createRuntimeProbe(opts: RuntimeProbeOptions): RuntimeProbe {
  let attached = false
  let cleanup: (() => void) | null = null
  let crashes = 0
  let nearMisses = 0

  const onConsoleError: ConsoleErrorListener = (message, isWebGpu, stack) => {
    if (!opts.isEnabled()) return
    const firstLine = message.split('\n', 1)[0] || message
    opts.pushEvent('console_error', {
      message: message.slice(0, 300),
      webgpu: isWebGpu,
      ...(stack ? { stack: stack.slice(0, 360) } : {}),
    })
    opts.pushAnomaly(
      'console_error',
      isWebGpu ? 'critical' : 'high',
      `${isWebGpu ? 'WebGPU console error' : 'Console error'}: ${firstLine.slice(0, 140)}`,
      { message: message.slice(0, 500), webgpu: isWebGpu, ...(stack ? { stack: stack.slice(0, 2400) } : {}) },
      opts.playerCell(),
      `console_error:${firstLine.replace(/\d+/g, '#').slice(0, 80)}`,
      3000,
    )
  }

  const onWindowError: EventListener = (raw) => {
    const e = raw as ErrorEvent
    const msg = e.message || String(e.error || 'script error')
    const where = e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : ''
    const stack = String((e.error as Error | undefined)?.stack ?? '')
    opts.pushEvent('error', {
      message: msg.slice(0, 300),
      source: where.slice(0, 200),
      ...(stack ? { stack: stack.slice(0, 360) } : {}),
    })
    opts.pushAnomaly(
      'runtime_error',
      'critical',
      `Runtime error: ${msg.slice(0, 140)}`,
      { message: msg.slice(0, 500), source: where, stack: stack.slice(0, 2400) },
      opts.playerCell(),
      `runtime_error:${msg.slice(0, 80)}`,
      3000,
    )
  }

  const onUnhandledRejection: EventListener = (raw) => {
    const e = raw as PromiseRejectionEvent
    const reason = e.reason instanceof Error ? e.reason.message : String(e.reason ?? 'unhandled rejection')
    const stack = e.reason instanceof Error ? String(e.reason.stack ?? '') : ''
    opts.pushEvent('unhandledrejection', {
      message: reason.slice(0, 300),
      ...(stack ? { stack: stack.slice(0, 360) } : {}),
    })
    opts.pushAnomaly(
      'runtime_error',
      'critical',
      `Unhandled rejection: ${reason.slice(0, 140)}`,
      { message: reason.slice(0, 500), stack: stack.slice(0, 2400) },
      opts.playerCell(),
      `rejection:${reason.slice(0, 80)}`,
      3000,
    )
  }

  const onCrashEvent: EventListener = (raw) => {
    crashes++
    const detail = (raw as CustomEvent).detail as Record<string, unknown> | undefined
    opts.pushEvent('crash', detail ?? {})
  }

  const onNearMissEvent: EventListener = (raw) => {
    nearMisses++
    const detail = (raw as CustomEvent).detail as Record<string, unknown> | undefined
    opts.pushEvent('nearmiss', detail ?? {})
  }

  return {
    name: 'runtime',
    get attached() { return attached },
    get crashes() { return crashes },
    get nearMisses() { return nearMisses },

    recordCrash() {
      crashes++
    },

    attach() {
      if (attached) return
      const consoleObj: ConsoleErrorTarget | null = opts.consoleTarget !== undefined
        ? opts.consoleTarget
        : (typeof console !== 'undefined' && typeof console.error === 'function' ? console : null)
      const winObj: EventTargetLike | null = opts.windowTarget !== undefined
        ? opts.windowTarget
        : (typeof window !== 'undefined' ? window : null)

      const installers: (() => () => void)[] = []
      if (consoleObj) {
        installers.push(() => attachConsoleErrorListener(consoleObj, onConsoleError))
      }
      if (winObj && typeof winObj.addEventListener === 'function') {
        installers.push(() => listenHook(winObj, 'error', onWindowError))
        installers.push(() => listenHook(winObj, 'unhandledrejection', onUnhandledRejection))
        installers.push(() => listenHook(winObj, 'voxelwright:crash', onCrashEvent))
        installers.push(() => listenHook(winObj, 'voxelwright:nearmiss', onNearMissEvent))
      }
      cleanup = installHooksAtomic(installers)
      attached = true
    },

    dispose() {
      if (!attached && !cleanup) return
      const fn = cleanup
      cleanup = null
      attached = false
      fn?.()
    },

    clear() {
      crashes = 0
      nearMisses = 0
    },
  }
}
