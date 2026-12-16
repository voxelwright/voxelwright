// Standalone Hierarchical State Machine for App Activity, Pause Gates, Modal Stack, Focus,
// Pointer Lock, and Unified Capture Key Dispatch (#1493).
//
// Designed with zero SF-specific knowledge so Wave 3A/3C (#1506 `createEngine(config)`) and
// Wave 4 (#1508 3-layer layout) can lift it directly into `engine/runtime/` without unwinding.

export type AppActivityState = 'arrival' | 'playing' | 'suspended' | 'lost'

export type PauseReason =
  | 'shell'
  | 'graphics-probe'
  | 'settings-apply'
  | 'feedback'
  | 'opaque-map'
  | 'manual'
  | 'lost'

export type AppModalKind =
  | 'settings'
  | 'overlay'
  | 'dialog'
  | 'shell'
  | 'terminal'
  | (string & {})

export type EscapeSource = 'keydown' | 'pointer-unlock'

export type PointerLockState = 'unlocked' | 'locked' | 'releasing'

export interface KeyEventLike {
  readonly code?: string
  readonly key?: string
  readonly repeat?: boolean
  readonly defaultPrevented?: boolean
  readonly cancelBubble?: boolean
  readonly isTrusted?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly target?: EventTarget | null
  preventDefault(): void
  stopPropagation(): void
  stopImmediatePropagation(): void
}

export interface AppModalSpec {
  /** Unique identifier for this modal instance (re-pushing the same id updates it in place). */
  readonly id: string
  /** Semantic category of the modal or overlay. */
  readonly kind: AppModalKind
  /** Dispatch priority (higher sits above lower; default 0; rebind=20, terminal=100). */
  readonly priority?: number
  /** Freezes solo simulation & audio while active (e.g. settings, race-menu, lobbies, feedback, connect, radio-picker). */
  readonly pausesSim?: boolean
  /** Covers the viewport opaquely so 3D rendering pauses while background streaming continues (e.g. full-screen map). */
  readonly opaque?: boolean | (() => boolean)
  /** Releases pointer lock on push if locked (default true). */
  readonly releasesPointerLock?: boolean
  /** Prevents Escape from opening Settings while this modal is active (default true). */
  readonly blocksSettingsEscape?: boolean
  /** Optional element to restore focus to when popped (if omitted, caller manages focus or HSM captures activeElement if `manageFocus` is true). */
  readonly manageFocus?: boolean
  /** Whether `onKeyDown` / `onEscape` intercept in the capture phase (true) or bubble phase (false, default). */
  readonly captureKeys?: boolean
  /** Called on keydown while this modal is active (top-most first). Return true to consume the event. */
  readonly onKeyDown?: (e: KeyEventLike) => boolean | void
  /** Called on Escape (`keydown` or browser `pointer-unlock`) when this modal is top-most. Return true if handled. */
  readonly onEscape?: (source: EscapeSource, e?: KeyEventLike) => boolean | void
  /** Called when the modal is popped. */
  readonly onPop?: () => void
}

export interface AppHsmHost {
  addEventListener?(type: string, fn: (e: unknown) => void, opts?: boolean | AddEventListenerOptions): void
  removeEventListener?(type: string, fn: (e: unknown) => void, opts?: boolean | EventListenerOptions): void
  docAddEventListener?(type: string, fn: (e: unknown) => void, opts?: boolean | AddEventListenerOptions): void
  docRemoveEventListener?(type: string, fn: (e: unknown) => void, opts?: boolean | EventListenerOptions): void
  getPointerLockElement?: () => Element | null
  exitPointerLock?: () => void
  requestPointerLock?: (target: Element) => Promise<unknown> | boolean | void
  getDefaultLockTarget?: () => Element | null
  getActiveElement?: () => Element | null
  isHidden?: () => boolean
  hasFocus?: () => boolean
  scheduleFrame?: (cb: () => void) => void
  scheduleTask?: (cb: () => void) => void
}

export interface AppHsmOptions {
  /** Host window/document/pointer-lock surface. Defaults to browser globals when present; pass a mock host in headless tests. */
  readonly host?: AppHsmHost | null
  /** Default element to lock pointer to (typically the primary canvas). */
  readonly defaultLockTarget?: Element | null
  /** Whether to start attached to host DOM events (default true when a host or `window` exists). */
  readonly attach?: boolean
}

export interface AppPauseSnapshot {
  readonly activity: AppActivityState
  readonly engaged: boolean
  readonly shared: boolean
  /** True when the App Shell suspended the game or the GPU device is lost (stop rAF). */
  readonly frameSuspended: boolean
  /** True when 3D rendering is paused for a probe, pending settings apply, or manual pause. */
  readonly renderPaused: boolean
  /** True when an opaque fullscreen modal (e.g. world map) covers the 3D scene. */
  readonly opaqueCover: boolean
  /** True when solo gameplay simulation is paused by an active menu/modal. */
  readonly menuPaused: boolean
  /** True when simulation stepping should freeze (`frameSuspended || renderPaused || opaqueCover || menuPaused`). */
  readonly simPaused: boolean
  /** True when world audio should pause. */
  readonly audioPaused: boolean
  /** Active pause reasons. */
  readonly reasons: readonly PauseReason[]
}

export interface AppHsmSnapshot {
  readonly pause: AppPauseSnapshot
  readonly pointerLock: PointerLockState
  readonly keysShut: boolean
  readonly modals: readonly { readonly id: string; readonly kind: AppModalKind; readonly priority: number }[]
  readonly topModalId: string | null
  readonly topModalKind: AppModalKind | null
}

export type KeyListenerFn = (e: KeyEventLike) => void
export type PlayKeyDispatcherFn = (e: KeyEventLike) => boolean | void
export type EscapeHookFn = (source: EscapeSource, e?: KeyEventLike) => boolean | void

export interface AppHsm {
  readonly activity: AppActivityState
  readonly engaged: boolean
  readonly shared: boolean
  readonly frameSuspended: boolean
  readonly renderPaused: boolean
  readonly opaqueCover: boolean
  readonly menuPaused: boolean
  readonly simPaused: boolean
  readonly audioPaused: boolean
  readonly keysShut: boolean
  readonly pointerLock: PointerLockState
  readonly locked: boolean
  readonly topModal: AppModalSpec | null

  // ── Lifecycle & Pause Reasons ──
  setEngaged(engaged: boolean): void
  setShared(shared: boolean): void
  setPauseReason(reason: PauseReason, active: boolean): void
  hasPauseReason(reason: PauseReason): boolean
  /** Optional external predicate for legacy menu modes not yet migrated to `pushModal`. */
  setExternalMenuPauseCheck(fn: (() => boolean) | null): void
  /** Optional external predicate blocking Escape from opening Settings (e.g. native `<dialog open>` or `[popover]:popover-open`). */
  setExternalSettingsEscapeBlock(fn: (() => boolean) | null): void

  // ── Modal Stack ──
  pushModal(spec: AppModalSpec): () => void
  popModal(id: string): boolean
  hasModal(kindOrId: AppModalKind | string): boolean
  canOpenSettingsOnEscape(): boolean

  // ── Key Gate & Unified Capture Dispatch ──
  setKeysShut(shut: boolean): void
  addShellKeyListener(fn: KeyListenerFn, capture?: boolean): () => void
  removeShellKeyListener(fn: KeyListenerFn, capture?: boolean): void
  setPlayKeyDispatcher(fn: PlayKeyDispatcherFn | null): void
  /** Registers a passive observer invoked on every capture-phase keydown (e.g. input device glyph tracking). */
  onKeyActivity(fn: (e: KeyEventLike) => void): () => void
  /** Registers a fallback Escape handler (e.g. opening Settings when no modal is open). */
  setSettingsEscapeHandler(fn: EscapeHookFn | null): void
  /** Registers a pointer-unlock Escape hearer (e.g. cancelling car entry when pointer lock exits via Escape). */
  onPointerEscape(fn: () => boolean | void): () => void
  /** Registers a listener invoked when the browser releases pointer lock non-programmatically. Return true if a mode consumed Escape. */
  onPointerUnlockCancel(fn: () => boolean | void): () => void
  /** Registers a listener invoked on `pointerlockerror` or rejected `requestPointerLock`. */
  onPointerLockError(fn: () => void): () => void
  /** Registers a listener invoked on `pointerlockchange` with the new locked state. */
  onPointerLockChange(fn: (locked: boolean, programmatic: boolean) => void): () => void

  // ── Single Pointer-Lock Coordinator ──
  setDefaultLockTarget(target: Element | null): void
  /** Releases pointer lock programmatically without triggering Escape or modal cancel. */
  releasePointerLock(reason?: string): boolean
  /** Requests pointer lock safely, catching synchronous throws and promise rejections. */
  requestPointerLock(target?: Element | null): Promise<boolean>

  // ── Explicit Event Entrypoints (also wired automatically to host when attached) ──
  /** Dispatches both capture and bubble phases in order (convenience for headless unit tests). */
  handleKeyDown(e: KeyEventLike): void
  handleKeyDownCapture(e: KeyEventLike): void
  handleKeyDownBubble(e: KeyEventLike): void
  handleKeyUp(e: KeyEventLike): void
  handlePointerLockChange(): void
  handlePointerLockError(): void
  handleBlurOrHidden(): void
  handleUserPointerDown(): void

  /** Subscribes to state changes (activity, pause reasons, modals, keysShut, pointerLock). */
  subscribe(fn: (snap: AppHsmSnapshot) => void): () => void
  snapshot(): AppHsmSnapshot
  destroy(): void
}

interface StoredModal {
  spec: AppModalSpec
  seq: number
  savedFocus: HTMLElement | null
}

function isEscapeKey(e: KeyEventLike): boolean {
  return e.code === 'Escape' || e.key === 'Escape'
}

function isBrowserHostAvailable(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined'
}

function createBrowserHost(defaultTarget: Element | null): AppHsmHost {
  return {
    addEventListener: (type, fn, opts) => window.addEventListener(type, fn as EventListener, opts),
    removeEventListener: (type, fn, opts) => window.removeEventListener(type, fn as EventListener, opts),
    docAddEventListener: (type, fn, opts) => document.addEventListener(type, fn as EventListener, opts),
    docRemoveEventListener: (type, fn, opts) => document.removeEventListener(type, fn as EventListener, opts),
    getPointerLockElement: () => document.pointerLockElement,
    exitPointerLock: () => { if (typeof document.exitPointerLock === 'function') document.exitPointerLock() },
    requestPointerLock: (target) => {
      const fn = (target as HTMLElement & { requestPointerLock?(): Promise<unknown> | void }).requestPointerLock
      if (typeof fn !== 'function') return false
      return fn.call(target)
    },
    getDefaultLockTarget: () => defaultTarget ?? document.querySelector('canvas'),
    getActiveElement: () => document.activeElement,
    isHidden: () => document.hidden,
    hasFocus: () => document.hasFocus(),
    scheduleFrame: (cb) => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => cb())
      else setTimeout(cb, 0)
    },
    scheduleTask: (cb) => { setTimeout(cb, 0) },
  }
}

export function createAppHsm(options: AppHsmOptions = {}): AppHsm {
  let defaultLockTarget: Element | null = options.defaultLockTarget ?? null
  const host: AppHsmHost | null =
    options.host !== undefined
      ? options.host
      : isBrowserHostAvailable()
        ? createBrowserHost(defaultLockTarget)
        : null

  let engaged = true
  let shared = false
  let keysShut = false
  const pauseReasons = new Set<PauseReason>()

  const modals: StoredModal[] = []
  let modalSeq = 0

  const shellListeners: { fn: KeyListenerFn; capture: boolean }[] = []
  let playKeyDispatcher: PlayKeyDispatcherFn | null = null
  let settingsEscapeHandler: EscapeHookFn | null = null
  let externalMenuPauseCheck: (() => boolean) | null = null
  let externalSettingsEscapeBlock: (() => boolean) | null = null

  const keyActivityListeners = new Set<(e: KeyEventLike) => void>()
  const pointerEscapeHearers = new Set<() => boolean | void>()
  const pointerUnlockCancelListeners = new Set<() => boolean | void>()
  const pointerLockErrorListeners = new Set<() => void>()
  const pointerLockChangeListeners = new Set<(locked: boolean, programmatic: boolean) => void>()
  const subscribers = new Set<(snap: AppHsmSnapshot) => void>()

  // Deterministic Escape / pointer-lock handshake state (zero wall-clock timers).
  let wasLocked = Boolean(host?.getPointerLockElement?.())
  let pendingProgrammaticUnlock = false
  /** True after a browser pointer-unlock opened Settings/handled Escape, until Escape keyup, next frame, or other input. */
  let awaitingCompanionEscapeKeydown = false
  /** True after a `keydown(Escape)` already handled Escape, suppressing a companion `pointerlockchange` in the same press. */
  let escapeHandledOnKeyDown = false
  /** Token bound to the most recent non-programmatic pointer-unlock's deferred callback so Escape consumption survives keyup/rAF. */
  let pendingUnlock: { consumed: boolean } | null = null
  let companionClearScheduled = false
  let destroyed = false

  const sortModals = (): void => {
    modals.sort((a, b) => {
      const pa = a.spec.priority ?? 0
      const pb = b.spec.priority ?? 0
      if (pa !== pb) return pa - pb
      return a.seq - b.seq
    })
  }

  const getActivity = (): AppActivityState => {
    if (pauseReasons.has('lost')) return 'lost'
    if (pauseReasons.has('shell')) return 'suspended'
    return engaged ? 'playing' : 'arrival'
  }

  const isFrameSuspended = (): boolean => pauseReasons.has('lost') || pauseReasons.has('shell')
  const isRenderPaused = (): boolean =>
    pauseReasons.has('graphics-probe') || pauseReasons.has('settings-apply') || pauseReasons.has('feedback') || pauseReasons.has('manual')
  const isOpaqueCover = (): boolean => {
    if (pauseReasons.has('opaque-map')) return true
    for (let i = 0; i < modals.length; i++) {
      const op = modals[i].spec.opaque
      if (typeof op === 'function' ? op() : Boolean(op)) return true
    }
    return false
  }
  const isMenuPaused = (): boolean => {
    if (shared || !engaged) return false
    for (let i = 0; i < modals.length; i++) if (modals[i].spec.pausesSim) return true
    return externalMenuPauseCheck ? externalMenuPauseCheck() : false
  }
  const isSimPaused = (): boolean => isFrameSuspended() || isRenderPaused() || isOpaqueCover() || isMenuPaused()

  const getPointerLockState = (): PointerLockState => {
    if (pendingProgrammaticUnlock) return 'releasing'
    return host?.getPointerLockElement?.() ? 'locked' : 'unlocked'
  }

  const getTopModal = (): AppModalSpec | null => (modals.length > 0 ? modals[modals.length - 1].spec : null)

  const snapshot = (): AppHsmSnapshot => {
    const activity = getActivity()
    const frameSuspended = isFrameSuspended()
    const renderPaused = isRenderPaused()
    const opaqueCover = isOpaqueCover()
    const menuPaused = isMenuPaused()
    const simPaused = frameSuspended || renderPaused || opaqueCover || menuPaused
    const top = getTopModal()
    return {
      pause: {
        activity,
        engaged,
        shared,
        frameSuspended,
        renderPaused,
        opaqueCover,
        menuPaused,
        simPaused,
        audioPaused: simPaused,
        reasons: [...pauseReasons],
      },
      pointerLock: getPointerLockState(),
      keysShut,
      modals: modals.map((m) => ({ id: m.spec.id, kind: m.spec.kind, priority: m.spec.priority ?? 0 })),
      topModalId: top?.id ?? null,
      topModalKind: top?.kind ?? null,
    }
  }

  const notify = (): void => {
    if (subscribers.size === 0) return
    const snap = snapshot()
    for (const fn of [...subscribers]) {
      try { fn(snap) } catch (err) { console.warn('app-hsm: subscriber failed', err) }
    }
  }

  const scheduleCompanionClear = (): void => {
    if (companionClearScheduled) return
    companionClearScheduled = true
    const clear = () => {
      companionClearScheduled = false
      awaitingCompanionEscapeKeydown = false
      escapeHandledOnKeyDown = false
    }
    if (host?.scheduleFrame) host.scheduleFrame(clear)
    else if (host?.scheduleTask) host.scheduleTask(clear)
  }

  const markEscapeHandledOnKeyDown = (): void => {
    if (pendingUnlock) {
      pendingUnlock.consumed = true
      pendingUnlock = null
    }
    escapeHandledOnKeyDown = true
    scheduleCompanionClear()
  }

  const cancelPendingUnlock = (): void => {
    if (pendingUnlock) {
      pendingUnlock.consumed = true
      pendingUnlock = null
    }
  }

  const canOpenSettingsOnEscape = (): boolean => {
    if (keysShut || isFrameSuspended()) return false
    for (let i = 0; i < modals.length; i++) {
      if (modals[i].spec.blocksSettingsEscape !== false) return false
    }
    if (externalSettingsEscapeBlock?.()) return false
    return true
  }

  const shouldAttach = options.attach !== false && host !== null

  const releasePointerLock = (_reason?: string): boolean => {
    const locked = host?.getPointerLockElement?.() ?? null
    if (!locked || !host?.exitPointerLock) return false
    pendingProgrammaticUnlock = true
    try {
      host.exitPointerLock()
    } catch {
      // Browser refused or submission threw: clear pending flag so a later user unlock is never misclassified.
      pendingProgrammaticUnlock = false
      if (!host?.getPointerLockElement?.()) wasLocked = false
      return false
    }
    // Synchronously check if a mock/test or unattached host cleared pointerLockElement inline without firing an async event.
    if (!host?.getPointerLockElement?.() && (!wasLocked || !shouldAttach)) {
      pendingProgrammaticUnlock = false
      wasLocked = false
    }
    notify()
    return true
  }

  const firePointerLockError = (): void => {
    wasLocked = Boolean(host?.getPointerLockElement?.())
    pendingProgrammaticUnlock = false
    for (const fn of [...pointerLockErrorListeners]) {
      try { fn() } catch (err) { console.warn('app-hsm: pointerlockerror listener failed', err) }
    }
    notify()
  }

  const requestPointerLock = async (target?: Element | null): Promise<boolean> => {
    const el = target ?? defaultLockTarget ?? host?.getDefaultLockTarget?.() ?? null
    if (!el || !host?.requestPointerLock) return false
    try {
      const res = host.requestPointerLock(el)
      if (res === false) return false
      if (res && typeof (res as Promise<unknown>).then === 'function') {
        await res
      }
      return true
    } catch {
      firePointerLockError()
      return false
    }
  }

  const pushModal = (spec: AppModalSpec): (() => void) => {
    const existingIdx = modals.findIndex((m) => m.spec.id === spec.id)
    const regSeq = ++modalSeq
    let savedFocus: HTMLElement | null = null
    if (existingIdx >= 0) {
      savedFocus = modals[existingIdx].savedFocus
      modals[existingIdx] = { spec, seq: regSeq, savedFocus }
    } else {
      if (spec.manageFocus) {
        const active = host?.getActiveElement?.() ?? null
        if (typeof HTMLElement !== 'undefined' && active instanceof HTMLElement) savedFocus = active
      }
      modals.push({ spec, seq: regSeq, savedFocus })
    }
    sortModals()
    // Opening a new modal invalidates any earlier deferred pointer-unlock so it cannot dismiss the new modal.
    cancelPendingUnlock()
    if (spec.releasesPointerLock !== false) releasePointerLock(`modal:${spec.id}`)
    notify()
    let popped = false
    return () => {
      if (popped) return
      popped = true
      const current = modals.find((m) => m.spec.id === spec.id)
      if (!current || current.seq !== regSeq) return
      popModal(spec.id)
    }
  }

  const popModal = (id: string): boolean => {
    const idx = modals.findIndex((m) => m.spec.id === id)
    if (idx < 0) return false
    const [removed] = modals.splice(idx, 1)
    try { removed.spec.onPop?.() } catch (err) { console.warn('app-hsm: modal onPop failed', err) }
    if (removed.spec.manageFocus && removed.savedFocus) {
      const el = removed.savedFocus
      if (el.isConnected && typeof el.focus === 'function') {
        try { el.focus() } catch { /* element may no longer be focusable */ }
      }
    }
    notify()
    return true
  }

  const armCompanionGuard = (source: EscapeSource): void => {
    if (source === 'pointer-unlock') {
      awaitingCompanionEscapeKeydown = true
      scheduleCompanionClear()
    }
  }

  const dispatchEscape = (source: EscapeSource, e?: KeyEventLike): boolean => {
    // 1. Top-most modal with an explicit `onEscape` handles Escape first.
    for (let i = modals.length - 1; i >= 0; i--) {
      const m = modals[i].spec
      if (m.onEscape) {
        if (m.onEscape(source, e) === true) {
          armCompanionGuard(source)
          return true
        }
      }
      // If a modal is on the stack and blocks lower Escape handlers, stop cascading past it.
      if (m.blocksSettingsEscape !== false) {
        // Still allow pointer-escape hearers (e.g. car-entry) if the modal didn't consume it on pointer-unlock.
        if (source === 'pointer-unlock') break
        return false
      }
    }
    // 2. Pointer-unlock Escape hearers (e.g. active car-entry abort).
    if (source === 'pointer-unlock') {
      const hearers = [...pointerEscapeHearers]
      for (let i = hearers.length - 1; i >= 0; i--) {
        if (hearers[i]() === true) {
          armCompanionGuard(source)
          return true
        }
      }
    }
    // 3. Fallback: open Settings when nothing else owns Escape.
    if (canOpenSettingsOnEscape() && settingsEscapeHandler) {
      const opened = settingsEscapeHandler(source, e) === true
      if (opened) armCompanionGuard(source)
      return opened
    }
    return false
  }

  let lastCapturedEvent: KeyEventLike | null = null
  let lastCaptureConsumed = false

  const handleKeyDownCapture = (e: KeyEventLike): void => {
    if (destroyed) return
    for (const fn of [...keyActivityListeners]) {
      try { fn(e) } catch (err) { console.warn('app-hsm: key activity listener failed', err) }
    }
    lastCapturedEvent = e
    lastCaptureConsumed = false
    const wasShut = keysShut

    // Layer 0: Shell / Studio capture & bubble listeners (key-gate semantics).
    if (shellListeners.length > 0) {
      const ordered = [...shellListeners.filter((l) => l.capture), ...shellListeners.filter((l) => !l.capture)]
      for (let i = 0; i < ordered.length; i++) {
        if (e.cancelBubble) break
        try { ordered[i].fn(e) } catch (err) { console.warn('app-hsm: shell key listener failed', err) }
      }
    }
    if (wasShut) {
      e.stopImmediatePropagation()
      lastCaptureConsumed = true
      return
    }
    if (e.cancelBubble) {
      lastCaptureConsumed = true
      return
    }

    const esc = isEscapeKey(e)
    // Any non-Escape keydown proves a companion Escape keydown for a prior pointer-unlock will not arrive.
    if (!esc) {
      awaitingCompanionEscapeKeydown = false
    } else if (awaitingCompanionEscapeKeydown) {
      awaitingCompanionEscapeKeydown = false
      e.preventDefault()
      e.stopImmediatePropagation()
      lastCaptureConsumed = true
      return
    }

    // Layer 1 (capture): Capture-phase modals (e.g. settings-rebind, phone, quick-menu), top-most first.
    // Enforce modal stack ownership across phases: a higher blocking modal stops lower capture modals from stealing keys/Escape.
    for (let i = modals.length - 1; i >= 0; i--) {
      const m = modals[i].spec
      if (m.captureKeys) {
        if (m.onKeyDown) {
          const handled = m.onKeyDown(e)
          if (handled === true || e.cancelBubble) {
            if (handled === true) e.stopImmediatePropagation()
            if (esc) markEscapeHandledOnKeyDown()
            lastCaptureConsumed = true
            return
          }
        }
        if (esc && !e.repeat && !e.defaultPrevented && m.onEscape) {
          if (m.onEscape('keydown', e) === true) {
            e.preventDefault()
            e.stopImmediatePropagation()
            markEscapeHandledOnKeyDown()
            lastCaptureConsumed = true
            return
          }
        }
      }
      if (m.blocksSettingsEscape !== false) break
    }
  }

  const handleKeyDownBubble = (e: KeyEventLike): void => {
    if (destroyed) return
    if (lastCapturedEvent === e && lastCaptureConsumed) {
      lastCapturedEvent = null
      lastCaptureConsumed = false
      return
    }
    lastCapturedEvent = null
    lastCaptureConsumed = false
    if (keysShut || e.cancelBubble) return

    const esc = isEscapeKey(e)

    // Layer 2 (bubble): Bubble-phase modals (e.g. Settings console, map, terminal lost), top-most first.
    // Enforce modal stack ownership across phases: a higher blocking modal prevents lower modals (and on Escape, lower layers) from stealing ownership.
    for (let i = modals.length - 1; i >= 0; i--) {
      const m = modals[i].spec
      if (!m.captureKeys) {
        if (m.onKeyDown) {
          const handled = m.onKeyDown(e)
          if (handled === true || e.cancelBubble) {
            if (esc) markEscapeHandledOnKeyDown()
            return
          }
        }
        if (esc && !e.repeat && !e.defaultPrevented && m.onEscape) {
          if (m.onEscape('keydown', e) === true) {
            e.preventDefault()
            e.stopPropagation()
            markEscapeHandledOnKeyDown()
            return
          }
        }
      }
      if (m.blocksSettingsEscape !== false) {
        if (esc) {
          if (!e.repeat) markEscapeHandledOnKeyDown()
          return
        }
        break
      }
    }

    // Layer 3 (bubble): Primary gameplay input dispatcher (`input.ts`).
    if (playKeyDispatcher && !e.cancelBubble) {
      const handled = playKeyDispatcher(e)
      if (handled === true) {
        if (esc) {
          e.preventDefault()
          markEscapeHandledOnKeyDown()
        }
        return
      }
    }

    // Layer 4 (bubble): Fallback Escape -> open Settings when no modal/dialog/input owns it.
    if (esc && !e.repeat && !e.defaultPrevented && !e.cancelBubble) {
      if (dispatchEscape('keydown', e)) {
        e.preventDefault()
        markEscapeHandledOnKeyDown()
      }
    }
  }

  const handleKeyDown = (e: KeyEventLike): void => {
    handleKeyDownCapture(e)
    if (!e.cancelBubble && !lastCaptureConsumed) handleKeyDownBubble(e)
    lastCapturedEvent = null
    lastCaptureConsumed = false
  }

  const handleKeyUp = (e: KeyEventLike): void => {
    if (isEscapeKey(e)) {
      awaitingCompanionEscapeKeydown = false
      escapeHandledOnKeyDown = false
    }
  }

  const handlePointerLockChange = (): void => {
    if (destroyed) return
    const nowLocked = Boolean(host?.getPointerLockElement?.())
    if (nowLocked) {
      wasLocked = true
      pendingProgrammaticUnlock = false
      awaitingCompanionEscapeKeydown = false
      escapeHandledOnKeyDown = false
      cancelPendingUnlock()
      for (const fn of [...pointerLockChangeListeners]) {
        try { fn(true, false) } catch (err) { console.warn('app-hsm: pointerlockchange listener failed', err) }
      }
      notify()
      return
    }
    if (!wasLocked) {
      if (pendingProgrammaticUnlock) {
        pendingProgrammaticUnlock = false
        notify()
      }
      return
    }
    wasLocked = false
    const wasProgrammatic = pendingProgrammaticUnlock
    pendingProgrammaticUnlock = false
    for (const fn of [...pointerLockChangeListeners]) {
      try { fn(false, wasProgrammatic) } catch (err) { console.warn('app-hsm: pointerlockchange listener failed', err) }
    }
    notify()

    if (wasProgrammatic) return

    // Non-programmatic unlock: cancel transient play modes (aim/wheel/etc.).
    let dismissed = false
    for (const fn of [...pointerUnlockCancelListeners]) {
      try { if (fn() === true) dismissed = true } catch (err) { console.warn('app-hsm: pointer unlock cancel failed', err) }
    }

    // If a companion `keydown(Escape)` already ran before this `pointerlockchange`, consume it now.
    if (escapeHandledOnKeyDown) {
      escapeHandledOnKeyDown = false
      return
    }

    cancelPendingUnlock()
    if (dismissed) {
      armCompanionGuard('pointer-unlock')
      return
    }
    const unlockToken = { consumed: false }
    pendingUnlock = unlockToken

    const afterTurn = () => {
      if (destroyed || unlockToken.consumed) return
      if (pendingUnlock === unlockToken) pendingUnlock = null
      if (host?.isHidden?.() || (host?.hasFocus && !host.hasFocus())) return
      if (host?.getPointerLockElement?.()) return
      if (escapeHandledOnKeyDown) {
        escapeHandledOnKeyDown = false
        return
      }
      dispatchEscape('pointer-unlock')
    }
    if (host?.scheduleTask) host.scheduleTask(afterTurn)
    else afterTurn()
  }

  const handleBlurOrHidden = (): void => {
    awaitingCompanionEscapeKeydown = false
    escapeHandledOnKeyDown = false
    pendingProgrammaticUnlock = false
    cancelPendingUnlock()
  }

  const handleUserPointerDown = (): void => {
    awaitingCompanionEscapeKeydown = false
  }

  // Attach host listeners once (single capture + single bubble `keydown` owned by the HSM).
  const onHostKeyDownCapture = (ev: unknown) => handleKeyDownCapture(ev as KeyEventLike)
  const onHostKeyDownBubble = (ev: unknown) => handleKeyDownBubble(ev as KeyEventLike)
  const onHostKeyUp = (ev: unknown) => handleKeyUp(ev as KeyEventLike)
  const onHostPointerDown = () => handleUserPointerDown()
  const onHostBlur = () => handleBlurOrHidden()
  const onHostVisibility = () => { if (host?.isHidden?.()) handleBlurOrHidden() }
  const onHostLockChange = () => handlePointerLockChange()
  const onHostLockError = () => firePointerLockError()

  if (shouldAttach && host) {
    host.addEventListener?.('keydown', onHostKeyDownCapture, true)
    host.addEventListener?.('keydown', onHostKeyDownBubble, false)
    host.addEventListener?.('keyup', onHostKeyUp, true)
    host.addEventListener?.('pointerdown', onHostPointerDown, true)
    host.addEventListener?.('blur', onHostBlur)
    host.docAddEventListener?.('visibilitychange', onHostVisibility)
    host.docAddEventListener?.('pointerlockchange', onHostLockChange)
    host.docAddEventListener?.('pointerlockerror', onHostLockError)
  }

  const findShellListener = (fn: KeyListenerFn, capture: boolean): number =>
    shellListeners.findIndex((l) => l.fn === fn && l.capture === capture)

  return {
    get activity() { return getActivity() },
    get engaged() { return engaged },
    get shared() { return shared },
    get frameSuspended() { return isFrameSuspended() },
    get renderPaused() { return isRenderPaused() },
    get opaqueCover() { return isOpaqueCover() },
    get menuPaused() { return isMenuPaused() },
    get simPaused() { return isSimPaused() },
    get audioPaused() { return isSimPaused() },
    get keysShut() { return keysShut },
    get pointerLock() { return getPointerLockState() },
    get locked() { return Boolean(host?.getPointerLockElement?.()) },
    get topModal() { return getTopModal() },

    setEngaged(next: boolean) {
      const v = Boolean(next)
      if (v === engaged) return
      engaged = v
      notify()
    },
    setShared(next: boolean) {
      const v = Boolean(next)
      if (v === shared) return
      shared = v
      notify()
    },
    setPauseReason(reason: PauseReason, active: boolean) {
      const had = pauseReasons.has(reason)
      if (active === had) return
      if (active) pauseReasons.add(reason)
      else pauseReasons.delete(reason)
      notify()
    },
    hasPauseReason: (reason) => pauseReasons.has(reason),
    setExternalMenuPauseCheck(fn) {
      const prev = isSimPaused()
      externalMenuPauseCheck = fn
      if (isSimPaused() !== prev) notify()
    },
    setExternalSettingsEscapeBlock(fn) { externalSettingsEscapeBlock = fn },

    pushModal,
    popModal,
    hasModal: (kindOrId) => modals.some((m) => m.spec.id === kindOrId || m.spec.kind === kindOrId),
    canOpenSettingsOnEscape,

    setKeysShut(shut: boolean) {
      const v = Boolean(shut)
      if (v === keysShut) return
      keysShut = v
      notify()
    },
    addShellKeyListener(fn, capture = false) {
      if (findShellListener(fn, capture) < 0) shellListeners.push({ fn, capture })
      return () => {
        const i = findShellListener(fn, capture)
        if (i >= 0) shellListeners.splice(i, 1)
      }
    },
    removeShellKeyListener(fn, capture = false) {
      const i = findShellListener(fn, capture)
      if (i >= 0) shellListeners.splice(i, 1)
    },
    setPlayKeyDispatcher(fn) { playKeyDispatcher = fn },
    onKeyActivity(fn) {
      keyActivityListeners.add(fn)
      return () => { keyActivityListeners.delete(fn) }
    },
    setSettingsEscapeHandler(fn) { settingsEscapeHandler = fn },
    onPointerEscape(fn) {
      pointerEscapeHearers.add(fn)
      return () => { pointerEscapeHearers.delete(fn) }
    },
    onPointerUnlockCancel(fn) {
      pointerUnlockCancelListeners.add(fn)
      return () => { pointerUnlockCancelListeners.delete(fn) }
    },
    onPointerLockError(fn) {
      pointerLockErrorListeners.add(fn)
      return () => { pointerLockErrorListeners.delete(fn) }
    },
    onPointerLockChange(fn) {
      pointerLockChangeListeners.add(fn)
      return () => { pointerLockChangeListeners.delete(fn) }
    },

    setDefaultLockTarget(target) { defaultLockTarget = target },
    releasePointerLock,
    requestPointerLock,

    handleKeyDown,
    handleKeyDownCapture,
    handleKeyDownBubble,
    handleKeyUp,
    handlePointerLockChange,
    handlePointerLockError: firePointerLockError,
    handleBlurOrHidden,
    handleUserPointerDown,

    subscribe(fn) {
      subscribers.add(fn)
      return () => { subscribers.delete(fn) }
    },
    snapshot,
    destroy() {
      if (destroyed) return
      destroyed = true
      if (shouldAttach) {
        host?.removeEventListener?.('keydown', onHostKeyDownCapture, true)
        host?.removeEventListener?.('keydown', onHostKeyDownBubble, false)
        host?.removeEventListener?.('keyup', onHostKeyUp, true)
        host?.removeEventListener?.('pointerdown', onHostPointerDown, true)
        host?.removeEventListener?.('blur', onHostBlur)
        host?.docRemoveEventListener?.('visibilitychange', onHostVisibility)
        host?.docRemoveEventListener?.('pointerlockchange', onHostLockChange)
        host?.docRemoveEventListener?.('pointerlockerror', onHostLockError)
      }
      modals.length = 0
      shellListeners.length = 0
      keyActivityListeners.clear()
      pointerEscapeHearers.clear()
      pointerUnlockCancelListeners.clear()
      pointerLockErrorListeners.clear()
      pointerLockChangeListeners.clear()
      subscribers.clear()
    },
  }
}

let activeAppHsm: AppHsm | null = null

/** Returns the active page `AppHsm`, lazily creating a browser-backed instance if none was registered. */
export function getActiveAppHsm(): AppHsm {
  if (!activeAppHsm) activeAppHsm = createAppHsm()
  return activeAppHsm
}

/** Registers the engine's authoritative `AppHsm` (called by composition root or `createEngine`). */
export function setActiveAppHsm(hsm: AppHsm): AppHsm {
  activeAppHsm = hsm
  return hsm
}
