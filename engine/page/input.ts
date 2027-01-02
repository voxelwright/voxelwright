// The page's primary owner of keys, pointer and touch (#243, #244). `main.ts` and most lanes read what is
// held and what was turned from here (a few overlays such as the minimap and radial HUD add their own key
// listeners), and add a mode to say what a key or a click means for the time being.
//
// Modes are a stack. The page's own (`moving`) is at the bottom; a lane pushes one over it:
//
//   typing    solid, text     the ask bar is open: keys are letters, nothing is held, the pointer is let go
//   aiming    (not solid)     the wand's: a click is its own, the keys and the look still move you
//   mounted   solid           in a seat: the keys and the look are the vehicle's, read from here by whoever drives it
//
// A key pressed or a click goes to the top mode first and on down until one takes it (returns true) or a
// solid mode has had its turn. What is held (`held`), what the head was turned by (`turn`) and the touch
// stick (`stick`) are the same for everyone: a mode acts on them only while it is `live`, which is until a
// solid mode is pushed over it. By default, changing modes clears held keys and pending turns, so a key held as the ask
// bar opens is not still held when it shuts.
//
// Taking a mode off takes only that mode, wherever it is in the stack. A mode is there exactly until its own
// owner takes it off: one lane taking its mode off (the feet's, as a ride starts or B is pressed) must never take
// another lane's with it, since that lane would go on thinking its mode is there and its keys would do nothing.

import { padYields } from './hud-enter.ts'
import { gamepad, radialDeadzone, TOUCH_DEADZONE, type DriveAxes, type GamepadRadioHooks, type PadNav, type RumbleImpact, type RumbleTelemetry } from './gamepad.ts'
import { getActiveAppHsm, type AppHsm, type KeyEventLike } from '../runtime/app-hsm.ts'
import { save, type StorageLike } from './save.ts'

export type { DriveAxes, PadNav, RumbleImpact, RumbleTelemetry }

/** Standard shooter yaw angle per raw mouse count (`m_yaw = 0.022°`, degrees). */
export const MOUSE_YAW_DEG = 0.022
/** Standard shooter yaw angle per raw mouse count (`m_yaw = 0.022°`, radians). */
export const MOUSE_YAW_RAD = MOUSE_YAW_DEG * (Math.PI / 180)
export const MOUSE_PREFS_KEY = 'vw.mousePrefs.v1' as const
export const DEFAULT_MOUSE_SENSITIVITY = 2.0
export const DEFAULT_ZOOM_SENSITIVITY = 1.0
export const MIN_MOUSE_SENSITIVITY = 0.05
export const MAX_MOUSE_SENSITIVITY = 20
export const MIN_ZOOM_SENSITIVITY = 0.1
export const MAX_ZOOM_SENSITIVITY = 5

export interface MousePrefs {
  readonly sensitivity: number
  readonly zoomSensitivity: number
}

export const DEFAULT_MOUSE_PREFS: MousePrefs = {
  sensitivity: DEFAULT_MOUSE_SENSITIVITY,
  zoomSensitivity: DEFAULT_ZOOM_SENSITIVITY,
}

export function clampMouseSensitivity(v: number): number {
  if (!Number.isFinite(v)) return DEFAULT_MOUSE_SENSITIVITY
  return Math.max(MIN_MOUSE_SENSITIVITY, Math.min(MAX_MOUSE_SENSITIVITY, Math.round(v * 1000) / 1000))
}

export function clampZoomSensitivity(v: number): number {
  if (!Number.isFinite(v)) return DEFAULT_ZOOM_SENSITIVITY
  return Math.max(MIN_ZOOM_SENSITIVITY, Math.min(MAX_ZOOM_SENSITIVITY, Math.round(v * 1000) / 1000))
}

export function loadMousePrefs(storage: StorageLike | null = save.prefs): MousePrefs {
  if (!storage) return DEFAULT_MOUSE_PREFS
  try {
    const raw = storage.getItem(MOUSE_PREFS_KEY)
    if (!raw) return DEFAULT_MOUSE_PREFS
    const p = JSON.parse(raw) as Partial<MousePrefs>
    return {
      sensitivity: typeof p.sensitivity === 'number' ? clampMouseSensitivity(p.sensitivity) : DEFAULT_MOUSE_SENSITIVITY,
      zoomSensitivity: typeof p.zoomSensitivity === 'number' ? clampZoomSensitivity(p.zoomSensitivity) : DEFAULT_ZOOM_SENSITIVITY,
    }
  } catch {
    return DEFAULT_MOUSE_PREFS
  }
}

export function saveMousePrefs(prefs: MousePrefs, storage: StorageLike | null = save.prefs): void {
  if (!storage) return
  try {
    storage.setItem(MOUSE_PREFS_KEY, JSON.stringify({
      sensitivity: clampMouseSensitivity(prefs.sensitivity),
      zoomSensitivity: clampZoomSensitivity(prefs.zoomSensitivity),
    }))
  } catch { /* private mode */ }
}

/**
 * Scoped zoom sensitivity scaling (`zoom_sensitivity_ratio_mouse`): scales turn rate proportionally to the tangent
 * of the active zoomed half-FOV relative to the unzoomed half-FOV (`tan(zoomFov/2) / tan(baseFov/2) * zoomSensitivity`).
 */
export function zoomSensitivityScale(
  zoomFovDeg: number | null | undefined,
  baseFovDeg: number | null | undefined,
  zoomSensitivity = DEFAULT_ZOOM_SENSITIVITY,
): number {
  if (
    zoomFovDeg === null ||
    zoomFovDeg === undefined ||
    baseFovDeg === null ||
    baseFovDeg === undefined ||
    !Number.isFinite(zoomFovDeg) ||
    !Number.isFinite(baseFovDeg) ||
    zoomFovDeg <= 0 ||
    baseFovDeg <= 0 ||
    zoomFovDeg >= baseFovDeg
  ) {
    return 1
  }
  const ratio = Math.tan((zoomFovDeg * Math.PI) / 360) / Math.tan((baseFovDeg * Math.PI) / 360)
  return ratio * clampZoomSensitivity(zoomSensitivity)
}

/** Converts raw mouse counts (`movementX` / `-movementY`) into radians using exact `m_yaw = 0.022°`. */
export function mouseDeltaRad(
  counts: number,
  sensitivity: number,
  opts?: { zoomSensitivity?: number; zoomFovDeg?: number | null; baseFovDeg?: number | null },
): number {
  if (!Number.isFinite(counts) || counts === 0) return 0
  return (
    counts *
    clampMouseSensitivity(sensitivity) *
    MOUSE_YAW_RAD *
    zoomSensitivityScale(opts?.zoomFovDeg ?? null, opts?.baseFovDeg ?? null, opts?.zoomSensitivity ?? DEFAULT_ZOOM_SENSITIVITY)
  )
}

/** The device the player used last (#382): what a prompt names. `keys` and `mouse` are a desk's, `touch` a screen's, `pad` a gamepad's. */
export type Device = 'keys' | 'mouse' | 'touch' | 'pad'

/** A key that does something by device: its label for each (game-ux rule 3, the last device used decides the prompt). */
export interface Glyphs { keys: string; touch?: string; pad?: string }
/** The pad's buttons by the standard mapping, as a prompt names them (the Xbox face letters; a DualSense reads the same places). */
export const PAD = { a: 'A', b: 'B', x: 'X', y: 'Y', lb: 'LB', rb: 'RB', lt: 'LT', rt: 'RT', view: 'View', menu: 'Menu', l3: 'L3', r3: 'R3', up: 'D-pad up', down: 'D-pad down', left: 'D-pad left', right: 'D-pad right' } as const
/** The label of a key for a device: the pad's or the touch's where there is one, else the keyboard's. */
export const glyph = (g: Glyphs, device: Device) => (device === 'pad' ? g.pad : device === 'touch' ? g.touch : undefined) ?? g.keys

export interface Mode {
  readonly name: string
  /** Whether the keys held now go on being held as it comes and goes. Unless told, they do but for a solid mode: a prompt
   * only adds an action, and whoever ran past a door had let go of every key as it came up (#1405). */
  readonly keepHeld?: boolean
  /** Stops what is under it: keys and clicks go no further down, and the modes below are not live. */
  readonly solid?: boolean
  /** Suppress continuous movement while the mode is present, including held analog controls. */
  readonly neutralMovement?: boolean
  /** Keys are letters here: none is held, and the pointer is let go as it starts. */
  readonly text?: boolean
  /** Every key is this mode's while it is on top, those that mean the same everywhere too (#247: an instrument's keys are notes, and Q is one). */
  readonly every?: boolean
  /** While this mode is live the picture does not take the pointer (a click on it is only a click) and no key means what it means everywhere (#450: a realm's first view, a still picture). Whatever a lane lays over it that is not solid leaves it so. */
  readonly still?: boolean
  /** It comes and goes by itself, as a car does beside the player: it goes beneath a menu, a text, a wheel or whatever else is open, and by its coming or going no key and no turn of the head is lost (#3331). */
  readonly under?: boolean
  /** Fatal mode (such as GPU loss): stays on top of the stack even if deferred modules push modes after it. */
  readonly terminal?: boolean
  /** A key going down (its `code`). True if this mode took it. */
  key?(code: string, e: KeyboardEvent): boolean | void
  /** A single pad press, after dialogs and before the ordinary play bindings. */
  padNav?(action: PadNav): boolean
  /** A click with the pointer held, or a tap on the use button. True if this mode took it. */
  use?(): boolean | void
  /** The wheel, by the event's `deltaY`. True if this mode took it. */
  wheel?(deltaY: number): boolean | void
  /** The picture's button going down with the pointer held (#226: the Cleave draws while it is held). True if this mode took it: the click that ends the press is then this mode's, and no `use`. */
  pointerDown?(): boolean | void
  /** That button coming up again, wherever the pointer is by then. True if this mode took it. `covered`: nobody let go of it, a solid mode is about to lie over this one (#2969). */
  pointerUp?(covered?: boolean): boolean | void
  /** The second button (a right click) with the pointer held. True if this mode took it. */
  rightClick?(): boolean | void
  /** Held secondary (RMB/L2). Touch keeps rightClick as a single tap. */
  rightDown?(): boolean
  rightUp?(): void
  zoom?(direction: 1 | -1): boolean
  /** The head about to be turned, by mouse, thumb or stick (radians: right, up). True if this mode took it: the view stays where it is (the Cleave's brush is steered instead). */
  move?(dx: number, dy: number): boolean | void
  /** Whatever this mode was in the middle of is called off: Escape, the pointer let go of, the window left. */
  cancel?(): void
}

export interface Input {
  /** Whether a key is down now, by its `code`. Never true in a text mode. */
  held(code: string): boolean
  /** How far the head was turned since this was last asked: [right, up] in radians. Asking takes it. */
  turn(): [number, number]
  /** The left thumb's stick on a phone: [right, back], each -1 to 1; [0, 0] with no thumb down. */
  readonly stick: readonly [number, number]
  /** Adds a mode on top. Returns what takes that mode off again, and only it: what was put over it since stays where it is. */
  push(mode: Mode): () => void
  /** Whether a mode of that name is in the stack with no solid mode over it. */
  live(name: string): boolean
  /** Whether a mode of that name is currently anywhere in the stack (even under another solid mode). */
  has?(name: string): boolean
  /** The name of the top mode. */
  readonly top: string
  /** Whether the picture holds the pointer. */
  readonly locked: boolean
  /** Requests pointer lock on the canvas for mouse play (no-op on touch/gamepad or in menus/modals). Never throws. */
  requestLock?(): Promise<boolean>
  /**
   * What took the held mouse from the player was put away. The look cue is due until they look again; with `retake` the
   * mouse is asked for first, and the cue is due only if the browser refuses.
   */
  mouseLeft?(retake?: boolean): void
  /** True when the mouse is unlocked in ordinary play on a mouse device and the player needs a look cue. */
  readonly lookCueNeeded?: boolean
  /** Hears `lookCueNeeded` change. Returns what stops it. */
  onLookCue?(hear: (needed: boolean) => void): () => void
  /** A key that means the same in every mode but a text one (Enter opens the ask bar). It is asked before the modes. Returns what unbinds it again. */
  always(code: string, act: (e: KeyboardEvent) => boolean | void): () => void
  /** Does what a click with the pointer held does: for the checks and for buttons a lane adds. */
  use(): void
  /** Dispatches a single key press through the active mode stack (e.g. mobile Reload tapping `KeyR`). */
  tap?(code: string): void
  /** Does what the picture's button going down (true) or coming up does, and what a right click does: for the checks and for buttons a lane adds. Returns whether a mode took the press. */
  press?(down: boolean): boolean
  secondary?(): void
  /** Registers whether the player currently holds a firearm (used by gamepad X reload vs use). */
  setHasFirearm?(fn: (() => boolean) | null): void
  /** Turns the head by so much (radians: right, up), as the mouse would: a live mode's `move` may take it. For the checks. */
  turnBy?(dx: number, dy: number): void
  /** Holds a key down or lets it up, as a key on the keyboard would be (an on-screen key for a thumb: up and down in flight). Nothing in a text mode. */
  hold(code: string, down: boolean): void
  /** Where the left thumb went down to steer, and where it is now (client px), while it is down: for what shows the stick. */
  readonly thumb: { readonly from: readonly [number, number]; readonly at: readonly [number, number] } | null
  /** Which half of the screen a touch on the picture is the move stick in (the other turns the head), or null for none:
   * every touch on the picture turns the head. 'left' unless a lane says otherwise (drive-touch.ts while driving). */
  stickSide: 'left' | 'right' | null
  /** Full analog driving axes from a connected gamepad, or null when no gamepad is active. */
  readonly driveAxes?: DriveAxes | null
  readonly movementBlocked?: boolean
  /** Polls connected gamepads once per frame (zero overhead when no gamepad is connected). */
  poll?(dt: number): void
  /** The device used last (#382): prompts read it, and say the pad's buttons to a pad. Also on `<html data-input>`. */
  readonly device?: Device
  /** Hears the device used last change. Returns what stops it. */
  onDevice?(hear: (device: Device) => void): () => void
  /** Hears the pointer lock released by the browser (Escape in play), not by our own exitPointerLock or focus loss. Return true to consume the event. Returns what stops it. */
  onPointerEscape?(hear: () => boolean | void): () => void
  /** Continuous dual-motor haptic feedback while driving; pass null to silence motors. */
  rumble?(telemetry: RumbleTelemetry | null): void
  /** One-shot strong-motor haptic pulse for hill landings, gear upshifts, and crash impacts. */
  pulse?(kind: RumbleImpact, intensity?: number): void
  /** Mouse look sensitivity (`m_yaw = 0.022°` per count). Persisted in `vw.mousePrefs.v1`. */
  sensitivity?: number
  /** Scoped zoom sensitivity ratio (`zoom_sensitivity_ratio_mouse`, default `1.0`). */
  zoomSensitivity?: number
  /** Updates active scoped zoom FOV (degrees) and unzoomed base FOV for proportional scoped turn scaling. */
  setZoomFov?(zoomFovDeg: number | null, baseFovDeg?: number): void
  /** Wires quick radio tuner callbacks onto the live gamepad controller. */
  setRadio?(hooks: GamepadRadioHooks | null): void
}

/** Whether keys typed there are letters of the page's own DOM (a line someone is writing on). A key, a fader or a radio in focus takes no letters: W still walks (#450). */
const PRESSED = new Set(['radio', 'checkbox', 'range', 'button'])
export const written = (target: EventTarget | null) => typeof HTMLElement !== 'undefined' && target instanceof HTMLElement && (target.isContentEditable || (target instanceof HTMLInputElement && !PRESSED.has(target.type)) || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement)

/** Keys that press whatever control has the focus (a key, a link, a toggle): there they are the control's, not the world's (#383). */
const PRESSES = new Set(['Enter', 'NumpadEnter', 'Space'])
const CONTROL = 'button, a[href], summary, input, [role="button"], [role="link"], [role="option"], [role="tab"], [role="radio"], [role="checkbox"], [role="switch"], [role="menuitem"]'
/** Whether a key pressed with the focus there presses a control of the page's own DOM (the picture and the page itself are no control). */
export const pressable = (target: EventTarget | null) => typeof Element !== 'undefined' && target instanceof Element && target !== document.body && target.tagName !== 'CANVAS' && !!target.closest(CONTROL)
/** Whether the focus is inside an open dialog: keys there are the dialog's, and none means what it means everywhere (#383). */
export const inDialog = (target: EventTarget | null) => typeof Element !== 'undefined' && target instanceof Element && !!target.closest('dialog[open], [aria-modal="true"]')

/**
 * Physical keys whose `Ctrl+<key>` browser default is preserved during active gameplay:
 * modifier keys themselves, Escape (pause/unlock), browser zoom (`game-ux` rule 14; `page-zoom.ts`), and F5/F11/F12.
 */
const CTRL_HOTKEY_ALLOW_CODES = new Set([
  'ControlLeft', 'ControlRight',
  'ShiftLeft', 'ShiftRight',
  'AltLeft', 'AltRight',
  'MetaLeft', 'MetaRight',
  'Escape',
  'Equal', 'Minus', 'NumpadAdd', 'NumpadSubtract', 'Digit0', 'Numpad0',
  'F5', 'F11', 'F12',
])

/**
 * Whether a `keydown` event during active gameplay should call `preventDefault()` to stop holding `Ctrl`
 * (e.g. crouch/descend with WASD, R, F, etc.) from triggering browser hotkeys (Save, Bookmark, Find, Reload, Print,
 * Select All, Tab switch, and Close Tab when Keyboard Lock is active).
 */
export function shouldBlockCtrlHotkey(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'code'>,
  hasSelection: () => boolean = () => false,
): boolean {
  if (!e.ctrlKey || e.metaKey || e.altKey) return false
  if (CTRL_HOTKEY_ALLOW_CODES.has(e.code)) return false
  // Keep DevTools (Ctrl+Shift+I) available unless Studio already consumed it in Layer 0.
  if (e.shiftKey && e.code === 'KeyI') return false
  // Keep Ctrl+C working when the player actively highlighted selectable text (e.g. chat log).
  if (!e.shiftKey && e.code === 'KeyC' && hasSelection()) return false
  return true
}

/** Grace window (ms) after releasing Ctrl so a racing browser-level Ctrl+W unload is still caught. */
const CTRL_UNLOAD_GRACE_MS = 250

/** Selectors for interactive DOM controls that expect a `click` on a touch tap (even while another finger is held down). */
const MULTI_TOUCH_CLICKABLE = 'button, a[href], label, input:not([type="range"]), select, textarea, summary, [role="button"], [role="option"], [role="tab"], [role="radio"], [role="checkbox"], [role="switch"], [tabindex]:not([tabindex="-1"]), #minimap, #ask-row, .tap, .says, [data-panel="radio-toast"], .ryt-lbl'
const TAP_SLOP_PX = 24
const TAP_MAX_MS = 750

/**
 * Wires an on-screen Use / Shoot button so touch presses fire immediately on `pointerdown`, hold cleanly for
 * hold-to-use tools (`press(true)` / `press(false)` such as the Laser or Cleave), fall back to `use()` for one-shot
 * tools, work during multi-touch while running, and never double-fire on single-touch synthetic clicks while keeping
 * keyboard and programmatic `.click()` working.
 */
export function bindUseButton(el: Element, controls: Pick<Input, 'use' | 'press'>): () => void {
  const pointers = new Set<number>()
  let heldPress = false
  let skipClickUntil = 0
  const release = () => {
    pointers.clear()
    if (heldPress) {
      heldPress = false
      controls.press?.(false)
    }
  }
  const onDown = (e: Event) => {
    const pe = e as PointerEvent
    if (pe.pointerType === 'mouse' && pe.button !== 0) return
    pe.preventDefault()
    pe.stopPropagation()
    try { (el as HTMLElement).setPointerCapture?.(pe.pointerId) } catch { /* synthetic pointer */ }
    const first = pointers.size === 0
    pointers.add(pe.pointerId)
    skipClickUntil = performance.now() + 450
    if (!first) return
    if (controls.press?.(true)) {
      heldPress = true
    } else {
      heldPress = false
      controls.use()
    }
  }
  const onUp = (e: Event) => {
    const pe = e as PointerEvent
    if (!pointers.delete(pe.pointerId)) return
    if (pointers.size === 0 && heldPress) {
      heldPress = false
      controls.press?.(false)
    }
  }
  const onClick = (e: Event) => {
    if (performance.now() < skipClickUntil) {
      skipClickUntil = 0
      e.preventDefault()
      return
    }
    controls.use()
  }
  const onHidden = () => { if (document.hidden) release() }
  el.addEventListener('pointerdown', onDown)
  for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) el.addEventListener(t, onUp)
  el.addEventListener('click', onClick)
  addEventListener('blur', release)
  document.addEventListener('visibilitychange', onHidden)
  return () => {
    release()
    el.removeEventListener('pointerdown', onDown)
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) el.removeEventListener(t, onUp)
    el.removeEventListener('click', onClick)
    removeEventListener('blur', release)
    document.removeEventListener('visibilitychange', onHidden)
  }
}

const multiTouchCanvases = new WeakSet<Element>()
let multiTouchInstalled = false

/**
 * Mobile browsers (iOS Safari, Android Chrome) suppress synthetic `click` events whenever more than one touch is active
 * (e.g. tapping Fly, Settings, a world cue, Phone, Minimap, or Social while still holding the left-thumb run stick, or
 * placing a second finger down before the first finger lifts). This bridge watches active touch pointers and dispatches
 * a standard bubbling `click` for clean multi-touch taps on interactive controls that did not already handle the touch
 * via `preventDefault()`, while never interfering with single-touch taps, drags, `<canvas>` touches, or double-firing.
 */
function enableMultiTouchClicks(canvas: HTMLCanvasElement) {
  multiTouchCanvases.add(canvas)
  if (multiTouchInstalled) return
  multiTouchInstalled = true
  type TouchTap = {
    downEvent: PointerEvent
    target: Element
    control: Element | null
    x: number
    y: number
    t: number
    multi: boolean
    moved: boolean
  }
  const active = new Map<number, TouchTap>()
  const syntheticClicks = new WeakSet<Event>()
  let swallowNative: { control: Element; until: number } | null = null

  const clickableOf = (target: EventTarget | null): Element | null => {
    if (!(target instanceof Element)) return null
    if (multiTouchCanvases.has(target) || target === document.body || target === document.documentElement) return null
    if (target.closest(':disabled, [aria-disabled="true"]')) return null
    const control = target.closest(MULTI_TOUCH_CLICKABLE)
    if (!control || multiTouchCanvases.has(control) || control.matches(':disabled, [aria-disabled="true"]')) return null
    return control
  }

  addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return
    const target = e.target instanceof Element ? e.target : null
    const control = clickableOf(target)
    if (swallowNative && control && (swallowNative.control === control || swallowNative.control.contains(control) || control.contains(swallowNative.control))) {
      swallowNative = null
    }
    const multi = active.size > 0 || !e.isPrimary
    if (active.size > 0) for (const other of active.values()) other.multi = true
    if (!target) return
    active.set(e.pointerId, {
      downEvent: e,
      target,
      control,
      x: e.clientX,
      y: e.clientY,
      t: performance.now(),
      multi,
      moved: false,
    })
  }, true)

  addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'touch') return
    const tap = active.get(e.pointerId)
    if (!tap || tap.moved) return
    if (Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > TAP_SLOP_PX) tap.moved = true
  }, true)

  addEventListener('pointercancel', (e) => {
    if (e.pointerType !== 'touch') return
    active.delete(e.pointerId)
  }, true)

  const pendingUp = new WeakMap<PointerEvent, { tap: TouchTap; control: Element }>()

  addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'touch') return
    const tap = active.get(e.pointerId)
    active.delete(e.pointerId)
    if (!tap || !tap.control) return
    const wasMulti = tap.multi || active.size > 0 || !e.isPrimary
    if (!wasMulti || tap.moved) return
    if (performance.now() - tap.t > TAP_MAX_MS) return
    if (Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > TAP_SLOP_PX) return
    const control = tap.control
    const rect = control.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      if (e.clientX < rect.left - 8 || e.clientX > rect.right + 8 || e.clientY < rect.top - 8 || e.clientY > rect.bottom + 8) return
    }
    pendingUp.set(e, { tap, control })
  }, true)

  // Dispatch synchronously in bubble phase so iOS Safari / mobile user-gesture activation stays live (for keyboard focus,
  // AudioContext wake, etc.) while still letting target `pointerup` handlers preventDefault() or stopPropagation() first.
  addEventListener('pointerup', (e) => {
    const pending = pendingUp.get(e)
    if (!pending) return
    pendingUp.delete(e)
    const { tap, control } = pending
    if (tap.downEvent.defaultPrevented || e.defaultPrevented) return
    if (!control.isConnected || control.matches(':disabled, [aria-disabled="true"]')) return
    const dispatchTarget = tap.target.isConnected && control.contains(tap.target) ? tap.target : control
    swallowNative = { control, until: performance.now() + 350 }
    const clickEv = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      detail: 1,
      clientX: e.clientX,
      clientY: e.clientY,
    })
    syntheticClicks.add(clickEv)
    dispatchTarget.dispatchEvent(clickEv)
  })

  addEventListener('click', (e) => {
    if (syntheticClicks.has(e)) return
    if (!e.isTrusted || !swallowNative) return
    if (performance.now() >= swallowNative.until) { swallowNative = null; return }
    const t = e.target
    if (t instanceof Element && (swallowNative.control === t || swallowNative.control.contains(t) || t.contains(swallowNative.control))) {
      e.preventDefault()
      e.stopImmediatePropagation()
      swallowNative = null
    }
  }, true)

  const clear = () => { active.clear(); swallowNative = null }
  addEventListener('blur', clear)
  document.addEventListener('visibilitychange', () => { if (document.hidden) clear() })
}

export function input(
  canvas: HTMLCanvasElement,
  { phone = false, useButton = null as Element | null, storage = save.prefs as StorageLike | null, hsm = getActiveAppHsm() as AppHsm } = {},
): Input {
  hsm.setDefaultLockTarget(canvas)
  type AlwaysHandler = (e: KeyboardEvent) => boolean | void
  const stack: Mode[] = [], down = new Set<string>(), everywhere = new Map<string, Set<AlwaysHandler>>()
  const runAlways = (code: string, e: KeyboardEvent): boolean => {
    const set = everywhere.get(code)
    if (!set) return false
    const list = [...set]
    for (let i = list.length - 1; i >= 0; i--) if (list[i](e) === true) return true
    return false
  }
  let mousePrefs = loadMousePrefs(storage)
  let activeZoomFov: number | null = null
  let activeBaseFov = 70
  let right = 0, up = 0
  const touch = { move: null as null | { id: number; x: number; y: number; dx: number; dy: number }, turn: null as null | { id: number; x: number; y: number } }
  const stick: [number, number] = [0, 0]
  let movementLocks = 0
  let stickSide: 'left' | 'right' | null = 'left'
  let lastCtrlAt = -Infinity
  const resetForMode = (mode: Mode) => {
    if (mode.under) return
    if (!(mode.keepHeld ?? !mode.solid)) { down.clear(); lastCtrlAt = -Infinity }
    right = 0; up = 0
  }
  const top = () => stack[stack.length - 1]
  /** From the top down, until one takes it or a solid one has been asked. Returns whether any mode took it. */
  const each = (ask: (mode: Mode) => boolean | void): boolean => {
    // Escape can dismiss a modal synchronously. The mode that received
    // the event still decides whether it may propagate to the world.
    for (let i = stack.length - 1; i >= 0; i--) {
      const mode = stack[i]
      if (!mode) continue
      if (ask(mode) === true) return true
      if (mode.solid) return false
    }
    return false
  }
  const use = () => each((m) => m.use?.())
  /** The head turned by so much: a live mode may take it for itself (`move`), else the view turns. */
  const turned = (dx: number, dy: number) => {
    if (dx === 0 && dy === 0) return
    let took = false
    each((m) => { if (m.move?.(dx, dy) === true) took = true; return took })
    if (!took) { right += dx; up += dy }
  }
  /** A press and its release (#226). Whether a mode took the press that is down now: the click that ends it is then not a `use`. */
  let pressTaken = false
  /** The mode that took the press that is down now: its release is that mode's alone, whatever has come over it since (#383:
   * a laser held as the wheel or the Make bar opened burned on, its release stopped by the solid mode on top). */
  let pressedBy: Mode | null = null
  /** The press that is down ends: its owner hears it come up (once), if it is still in the stack. */
  const release = (covered = false) => {
    const owner = pressedBy
    pressedBy = null
    return !!owner && stack.includes(owner) && owner.pointerUp?.(covered) === true
  }
  const press = (isDown: boolean) => {
    if (!isDown) return release()
    release()
    pressTaken = false
    each((m) => { if (m.pointerDown?.() === true) { pressTaken = true; pressedBy = m } return pressTaken })
    return pressTaken
  }
  /** A right click: whether a mode took it. */
  const secondary = () => { let took = false; each((m) => { if (m.rightClick?.() === true) took = true; return took }); return took }
  let aimingBy: Mode | null = null
  const releaseAim = () => {
    const owner = aimingBy
    aimingBy = null
    owner?.rightUp?.()
  }
  const holdSecondary = () => {
    let took = false
    each((m) => {
      if (m.rightDown?.()) { aimingBy = m; took = true }
      else took = m.rightClick?.() === true
      return took
    })
    return took
  }
  const zoom = (direction: 1 | -1) => {
    let took = false
    each((m) => { took = m.zoom?.(direction) === true; return took })
    return took
  }
  /** Every live mode that was in the middle of something calls it off, and a press that is down ends. */
  const cancel = () => {
    const count = stack.length, current = top()
    release(); releaseAim()
    each(mode => { mode.cancel?.() })
    return stack.length < count || top() !== current
  }
  const live = (name: string) => {
    for (let i = stack.length - 1; i >= 0; i--) { if (stack[i].name === name) return true; if (stack[i].solid) return false }
    return false
  }
  /** Whether a still mode is live: from the top down to the first solid one. */
  const still = () => { for (let i = stack.length - 1; i >= 0; i--) { if (stack[i].still) return true; if (stack[i].solid) return false } return false }
  const dispatchKey = (code: string) => {
    if (top()?.text) return
    const synth = typeof KeyboardEvent === 'function' ? new KeyboardEvent('keydown', { code }) : ({ code, preventDefault() {} } as unknown as KeyboardEvent)
    // A pad button or an on-screen key: no release follows, so nothing may wait for one (#1383).
    Object.defineProperty(synth, 'keydownOnly', { value: true })
    if (!top()?.every && !still() && runAlways(code, synth)) return
    each((m) => m.key?.(code, synth))
  }
  // ── The device used last (#382) ──
  let device: Device = phone ? 'touch' : 'keys'
  const hearers = new Set<(d: Device) => void>()
  const used = (d: Device) => {
    if (d === device) return
    device = d
    document.documentElement.dataset.input = d
    for (const h of hearers) h(d)
    syncLookCue()
  }
  document.documentElement.dataset.input = device

  // ── The pad in menus (#382): the d-pad moves the focus, A presses what has it, B backs out, Menu asks for the menu ──
  // A pad takes a menu only where one is up: an open dialog or popover, a panel a lane marks `data-pad-menu` while it is
  // open, a still view (the first view: its keys are the page's DOM), or a control the pad itself put the focus on.
  // Anywhere else its buttons are play's: the phone open while driving, or a question asked while one walks, leave them so.
  const LAYER = 'dialog[open], [aria-modal="true"], :popover-open, [data-pad-menu]'
  const FOCUSABLE = 'button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])'
  const shown = (el: Element) => !el.closest('[hidden], [inert]') && (el.checkVisibility?.({ visibilityProperty: true }) ?? el.getClientRects().length > 0)
  /** The control the pad last put the focus on, while it still has it. */
  let padFocused: Element | null = null
  addEventListener('focusin', (e) => { if (e.target !== padFocused) padFocused = null }, true)
  const menuOf = (): Element | null => {
    const a = document.activeElement
    const layers = [...document.querySelectorAll(LAYER)].filter(shown)
    const mine = layers.find((l) => a && l.contains(a))
    if (mine) return mine
    if (layers.length) return layers[layers.length - 1]
    if (still() || top()?.text) return document.body
    return a && a === padFocused ? document.body : null
  }
  const focusables = (scope: Element) => [...scope.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.matches(':disabled') && shown(el) && !(el instanceof HTMLInputElement && el.type === 'hidden'))
  const padFocus = (el: HTMLElement) => {
    padFocused = el
    el.focus({ focusVisible: true } as FocusOptions)
    padFocused = document.activeElement === el ? el : null
    el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }
  const nav = (act: PadNav): boolean => {
    const scope = menuOf()
    // Menu with no menu up: a question waiting for the pad (`data-pad-ask`, hud.ts `choose`) is taken up first, its first
    // answer in focus; else the page's menu, Settings (realm-ui.ts).
    if (act === 'menu' && (!scope || scope === document.body)) {
      const waiting = [...document.querySelectorAll<HTMLElement>('[data-pad-ask]')].find(shown)
      if (waiting) { delete waiting.dataset.padAsk; waiting.dataset.padMenu = ''; const first = focusables(waiting)[0]; if (first) padFocus(first); return true }
      if (runAlways('PadMenu', synthetic('PadMenu'))) return true
    }
    if (!scope) {
      // A solid mode that takes every key (the tool wheel, an instrument) is steered by its keys: the d-pad is the arrows.
      if (each(mode => mode.padNav?.(act))) return true
      const t = top()
      if (!t?.solid || !t.every) return false
      const code = act === 'accept' ? 'Enter' : act === 'back' ? 'Escape' : `Arrow${act[0].toUpperCase()}${act.slice(1)}`
      if (code === 'Escape') cancel()
      t.key?.(code, synthetic(code))
      return true
    }
    const a = document.activeElement instanceof HTMLElement && document.activeElement !== document.body && scope.contains(document.activeElement) ? document.activeElement : null
    if (act === 'back' || act === 'menu') {
      if (scope instanceof HTMLDialogElement) {
        const d = scope as HTMLDialogElement & { requestClose?: () => void }
        if (d.requestClose) d.requestClose()
        else if (d.dispatchEvent(new Event('cancel', { cancelable: true }))) d.close()
      } else if (scope.matches(':popover-open')) (scope as HTMLElement).hidePopover()
      else {
        const at = a ?? document.body
        at.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true, cancelable: true }))
        at.dispatchEvent(new KeyboardEvent('keyup', { code: 'Escape', key: 'Escape', bubbles: true }))
      }
      // (Focus the pad put on a key in play is let go of: the buttons are play's again.)
      if (scope === document.body && a && a === padFocused) { a.blur(); padFocused = null }
      return true
    }
    const list = focusables(scope)
    if (act === 'accept') {
      if (!a) { if (list[0]) padFocus(list[0]); return true }
      if (!written(a)) a.click()
      return true
    }
    if (!list.length) return true
    const at = a ? list.indexOf(a) : -1
    const back = act === 'up' || act === 'left'
    padFocus(list[at < 0 ? (back ? list.length - 1 : 0) : (at + (back ? -1 : 1) + list.length) % list.length])
    return true
  }
  function synthetic(code: string) {
    return typeof KeyboardEvent === 'function' ? new KeyboardEvent('keydown', { code }) : ({ code, preventDefault() {} } as unknown as KeyboardEvent)
  }
  let hasFirearmFn: (() => boolean) | null = null
  const pad = gamepad({
    key: dispatchKey,
    use,
    secondary: holdSecondary,
    secondaryUp: releaseAim,
    primary: (down) => (down ? live('fighting') && press(true) : press(false)),
    zoom,
    hasFirearm: () => hasFirearmFn?.() ?? false,
    isMounted: () => live('mounted'),
    isNearVehicle: () => (live('beside') || live('take') || live('no-way-in')) && !padYields(),
    isText: () => !!top()?.text,
    nav,
    touched: () => used('pad'),
  })

  hsm.onKeyActivity((e) => { if (e.isTrusted) used('keys') })
  addEventListener('pointerdown', (e) => { if (e.isTrusted) used(e.pointerType === 'touch' ? 'touch' : 'mouse') }, true)
  // (Not the mouse events a browser makes up after a touch.)
  addEventListener('mousemove', (e) => { if (e.isTrusted && (e.movementX || e.movementY) && !(e as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities?.firesTouchEvents) used('mouse') }, true)
  const isInActivePlay = (target: EventTarget | null = typeof document !== 'undefined' ? document.activeElement : null): boolean =>
    hsm.engaged && !hsm.keysShut && !hsm.topModal && !top()?.text && !still() && !written(target) && !inDialog(target)
  const ctrlActive = (): boolean =>
    down.has('ControlLeft') || down.has('ControlRight') || performance.now() - lastCtrlAt < CTRL_UNLOAD_GRACE_MS

  /** A menu or a dialog is up over the page: Tab goes round its controls, whatever mode is on top. */
  const modalUp = () => [...document.querySelectorAll('dialog[open], [aria-modal="true"]')].some(shown)
  /**
   * The game took this key, so the browser does nothing more with it. Left alone, Tab also moved the focus to the next
   * control of the page: the Make line opens when it gets the focus, and the player came back from WASTED typing (#3322).
   * The map takes every key too and is gone through by the browser's Tab, as any menu is, so there it stays the browser's.
   */
  const keepFromBrowser = (e: KeyboardEvent) => { if (e.code === 'Escape' || (e.code === 'Tab' && !modalUp())) e.preventDefault() }
  /** Keys that were down while a mode took every key. Held on after it, each still counts as held, but is no new press. */
  const spent = new Set<string>()
  hsm.setPlayKeyDispatcher((ev: KeyEventLike) => {
    const e = ev as unknown as KeyboardEvent
    if (written(e.target) || top()?.text) return false
    // Prevent holding Ctrl during active gameplay (e.g. crouch/descend + WASD/R/F/Tab) from triggering browser hotkeys.
    if (isInActivePlay(e.target)) {
      if (e.code === 'ControlLeft' || e.code === 'ControlRight' || e.ctrlKey) lastCtrlAt = performance.now()
      // (Asked for Ctrl+C alone: to read the selected words the browser lays the whole page out first, 2 to 4 ms at every key
      // pressed or repeated in play, #2590.)
      if (shouldBlockCtrlHotkey(e, () => typeof getSelection === 'function' && Boolean(getSelection()?.toString()))) e.preventDefault()
    }
    // Enter or Space with a key, a link or a toggle in focus presses it: it does not open the Make bar, jump, or stay held (#383).
    // (A key that only has the focus because the mouse pressed it is let go of instead, in play, so Space jumps as it did.)
    if (PRESSES.has(e.code) && pressable(e.target)) {
      const el = e.target as HTMLElement
      // (A key of play over the picture, `data-play-key` (the held tool's key, the thumb keys), leaves Space to the world:
      // the focus comes back to the held key after a choice by the keys, and the next Space is a jump. Enter still presses
      // it. #13)
      const playKey = e.code === 'Space' && !inDialog(el) && !!el.closest('[data-play-key]')
      if (inDialog(el) || (el !== pointed && !playKey)) return false
      el.blur()
      e.preventDefault()
    }
    // (With ⌘ down a Mac sends no keyup for the letter: it is not held, or it would walk on for good. #383)
    if (!e.metaKey || !/^(Key|Digit)/.test(e.code)) down.add(e.code)
    if (top()?.every) spent.add(e.code)
    else if (!e.repeat) spent.delete(e.code)
    else if (spent.has(e.code)) {
      keepFromBrowser(e)
      return true
    }
    if (e.code === 'Escape' && cancel()) {
      e.preventDefault()
      return true
    }
    if (!top()?.every && !still() && !inDialog(e.target) && runAlways(e.code, e)) {
      keepFromBrowser(e)
      return true
    }
    if (each((m) => m.key?.(e.code, e))) {
      keepFromBrowser(e)
      return true
    }
    return false
  })
  // The control the pointer last pressed, while it keeps the focus that press gave it (any other focus forgets it).
  // (Not `:focus-visible`: a key pressed on it makes it so before the keydown is heard.)
  let pointed: Element | null = null
  addEventListener('pointerdown', (e) => { pointed = e.target instanceof Element ? e.target.closest(CONTROL) : null }, true)
  addEventListener('focusin', (e) => { if (e.target !== pointed) pointed = null }, true)
  addEventListener('keyup', (e) => {
    if ((e.code === 'ControlLeft' || e.code === 'ControlRight') && down.has(e.code)) lastCtrlAt = performance.now()
    down.delete(e.code); spent.delete(e.code)
    // ⌘ let go: any letter or digit pressed under it has had its keyup swallowed by the system.
    if (e.code === 'MetaLeft' || e.code === 'MetaRight') for (const c of down) if (/^(Key|Digit)/.test(c)) down.delete(c)
  })
  // A window that is left never hears the keys or touches come up.
  let dragLook: { startX: number; startY: number; x: number; y: number; moved: boolean } | null = null
  let lockFailures = 0
  const clearAll = () => { down.clear(); spent.clear(); lastCtrlAt = -Infinity; touch.move = null; touch.turn = null; dragLook = null; cancel() }
  addEventListener('blur', clearAll)
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearAll() })
  // In a non-fullscreen browser tab, browsers intercept Ctrl+W / Ctrl+Shift+W / Ctrl+F4 before JS `keydown` runs.
  // Guard `beforeunload` only while Ctrl is actively held in gameplay so accidental crouch+forward never silently kills
  // the tab, while leaving normal closing, pausing (Esc -> Settings), F5, and navigation completely unimpeded.
  addEventListener('beforeunload', (e: BeforeUnloadEvent) => {
    if (!isInActivePlay() || !ctrlActive()) return
    // A native leave-site prompt swallows keyup events; clear held keys so Ctrl never sticks after canceling.
    down.clear()
    lastCtrlAt = -Infinity
    e.preventDefault()
    e.returnValue = ''
  })
  // Prevent Ctrl+Click (macOS) or right-click over the canvas from popping up the browser context menu mid-play.
  canvas.addEventListener('contextmenu', (e) => { if (isInActivePlay(e.target)) e.preventDefault() })
  // Pointer lock & Escape coordination live in AppHsm (#1493): zero exitPointerLock monkey-patching or wall-clock debounces.
  let hasLooked = false
  /** The mouse was let go in play and not taken back: by Esc, or for the phone (`mouseLeft`). Due until they look again. */
  let relookDue = false
  let retaking = false
  let lookCueNeeded = false
  const lookCueHearers = new Set<(needed: boolean) => void>()
  const LOOK_BLOCKED_CLASSES = [
    'map-open', 'phone-open', 'mack-scene', 'garage-work',
    'auto-store-open', 'workbench', 'quick-menu-open', 'choosing', 'drawer',
  ] as const
  const LOOK_TRANSITION_CLASSES = ['first', 'arriving', 'entry-going', 'scoped'] as const
  const hasLookBlock = (includeTransition: boolean): boolean => {
    const html = typeof document !== 'undefined' ? document.documentElement : null
    if (!html) return false
    if (html.dataset?.vxStudioActive === '1' || html.dataset?.vxModalOpen === '1') return true
    const cl = html.classList
    if (!cl) return false
    for (let i = 0; i < LOOK_BLOCKED_CLASSES.length; i++) if (cl.contains(LOOK_BLOCKED_CLASSES[i])) return true
    if (includeTransition) {
      for (let i = 0; i < LOOK_TRANSITION_CLASSES.length; i++) if (cl.contains(LOOK_TRANSITION_CLASSES[i])) return true
    }
    return false
  }
  const isBlockedForLookCue = (): boolean => {
    if (hasLookBlock(true)) return true
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      for (const el of document.querySelectorAll('dialog[open], [aria-modal="true"]:not([hidden])')) {
        if (shown(el)) return true
      }
    }
    return false
  }
  const isMouseDevice = (): boolean => !phone && (device === 'keys' || device === 'mouse')
  const canShowLookCue = (requireUnlocked = true): boolean => {
    if (!isMouseDevice()) return false
    if (requireUnlocked && document.pointerLockElement === canvas) return false
    if (!hsm.engaged || hsm.topModal || still() || top()?.text || overlayOpen()) return false
    if (!live('moving') && !live('mounted')) return false
    if (isBlockedForLookCue()) return false
    return true
  }
  const syncLookCue = () => {
    if (hasLooked && !relookDue && !lookCueNeeded) return
    const next = (!hasLooked || relookDue) && canShowLookCue(true)
    if (next === lookCueNeeded) return
    lookCueNeeded = next
    for (const h of lookCueHearers) h(next)
  }
  const onPointerLockError = () => {
    pressTaken = false
    dragLook = null
    lockFailures++
    release()
    releaseAim()
    if (retaking) relookDue = true
    retaking = false
    syncLookCue()
  }
  const mouseLeft = (retake = false) => {
    // (The release may still be on its way, so the picture can hold the mouse yet: the cue then waits for it.)
    if (!retake) { relookDue = true; syncLookCue(); return }
    retaking = true
    void hsm.requestPointerLock(canvas).then((ok) => { if (!ok && retaking) onPointerLockError() })
  }
  const requestLock = async (): Promise<boolean> => {
    if (!isMouseDevice()) return false
    if (hsm.topModal || top()?.text || overlayOpen() || hasLookBlock(false)) return false
    const ok = await hsm.requestPointerLock(canvas)
    syncLookCue()
    return ok && document.pointerLockElement === canvas
  }
  hsm.onPointerLockError(onPointerLockError)
  hsm.onPointerLockChange((nowLocked, programmatic) => {
    if (nowLocked) {
      lockFailures = 0
      dragLook = null
      relookDue = false
      retaking = false
    } else {
      pressTaken = false
      release()
      releaseAim()
      if (!programmatic && !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus())) {
        relookDue = true
      }
    }
    syncLookCue()
  })
  hsm.subscribe(() => { syncLookCue() })
  if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
    new MutationObserver(() => { syncLookCue() }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-vx-studio-active', 'data-vx-modal-open'],
    })
  }
  hsm.onPointerUnlockCancel(cancel)
  // The BayOS phone is laid over the picture, not beside it (#1823): a click on the world seen past it is not the world's.
  // Not its press, not its click (the pointer lock is not taken back behind it, which would also send every later
  // click to the canvas and none to the phone), and not the click that ends a press which began under it, even when
  // that press itself put the phone away (a tap on the open world stows the sheet on pointer-up, before the click).
  const overlayOpen = () => hsm.hasModal('phone')
  let overlayPress = false
  canvas.addEventListener('mousedown', (e) => {
    pressTaken = false
    overlayPress = overlayOpen()
    if (overlayPress || phone || still()) return
    if (document.pointerLockElement !== canvas) {
      if (e.button === 0 && lockFailures > 0) dragLook = { startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, moved: false }
      return
    }
    if (e.button === 0) press(true)
    // (with the pointer held a browser says `click` for the second button too: one a mode took is that mode's, as a press is)
    else if (e.button === 2) pressTaken = holdSecondary()
  })
  // The button comes up wherever the pointer is: a press a mode took must always end.
  let suppressClickAfterDrag = false
  addEventListener('mouseup', (e) => {
    if (e.button === 0 && dragLook) {
      suppressClickAfterDrag = dragLook.moved
      dragLook = null
    }
    if (e.button === 0 && !phone) press(false)
    if (e.button === 2 && !phone) releaseAim()
  })
  canvas.addEventListener('click', () => {
    const underOverlay = overlayPress || overlayOpen()
    overlayPress = false
    if (underOverlay || phone || still()) return
    if (suppressClickAfterDrag) { suppressClickAfterDrag = false; return }
    if (document.pointerLockElement === canvas) { if (pressTaken) pressTaken = false; else use() }
    else void requestLock()
  })
  if (useButton) bindUseButton(useButton, { use, press })
  enableMultiTouchClicks(canvas)
  const mouseOpts: { zoomSensitivity: number; zoomFovDeg: number | null; baseFovDeg: number } = { zoomSensitivity: mousePrefs.zoomSensitivity, zoomFovDeg: activeZoomFov, baseFovDeg: activeBaseFov }
  const applyMouseDelta = (dx: number, dy: number) => {
    if (dx === 0 && dy === 0) return
    if ((!hasLooked || relookDue) && canShowLookCue(false)) {
      hasLooked = true
      relookDue = false
      syncLookCue()
    }
    mouseOpts.zoomSensitivity = mousePrefs.zoomSensitivity
    mouseOpts.zoomFovDeg = activeZoomFov
    mouseOpts.baseFovDeg = activeBaseFov
    turned(
      mouseDeltaRad(dx, mousePrefs.sensitivity, mouseOpts),
      mouseDeltaRad(-dy, mousePrefs.sensitivity, mouseOpts),
    )
  }
  let lastRawPointerAt = -1e9
  // Prefer unbuffered `pointerrawupdate` under pointer lock (Chromium) to avoid waiting for vsync-aligned `mousemove`
  // dispatch (saves up to 1 frame of look latency); keep `mousemove` for browsers without it and synthetic events.
  if (typeof window !== 'undefined' && 'onpointerrawupdate' in window) {
    addEventListener('pointerrawupdate', (ev) => {
      if (document.pointerLockElement !== canvas) return
      const pe = ev as PointerEvent
      if (!pe.isTrusted) return
      lastRawPointerAt = performance.now()
      const coalesced = typeof pe.getCoalescedEvents === 'function' ? pe.getCoalescedEvents() : null
      if (coalesced && coalesced.length > 0) {
        let dx = 0, dy = 0
        for (let i = 0; i < coalesced.length; i++) { dx += coalesced[i].movementX; dy += coalesced[i].movementY }
        applyMouseDelta(dx, dy)
      } else {
        applyMouseDelta(pe.movementX, pe.movementY)
      }
    }, { passive: true })
  }
  addEventListener('mousemove', (e) => {
    if (document.pointerLockElement !== canvas) {
      if (dragLook && !phone && !still()) {
        const dx = e.clientX - dragLook.x, dy = e.clientY - dragLook.y
        dragLook.x = e.clientX; dragLook.y = e.clientY
        if (Math.hypot(e.clientX - dragLook.startX, e.clientY - dragLook.startY) > 3) dragLook.moved = true
        applyMouseDelta(dx, dy)
      }
      return
    }
    if (e.isTrusted && performance.now() - lastRawPointerAt < 100) return
    applyMouseDelta(e.movementX, e.movementY)
  }, { passive: true })
  addEventListener('wheel', (e) => { if (!written(e.target) && e.deltaY) each((m) => m.zoom?.(e.deltaY < 0 ? 1 : -1) || m.wheel?.(e.deltaY)) }, { passive: true })
  // A phone: the left half of the screen is a stick to move by, the right half turns the head.
  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return
    // A browser may only keep the screen on once it has been touched.
    void (navigator as Navigator & { wakeLock?: { request(kind: 'screen'): Promise<unknown> } }).wakeLock?.request('screen').catch(() => {})
    try { canvas.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
    const left = e.clientX < innerWidth / 2
    if (stickSide && left === (stickSide === 'left')) {
      if (!touch.move) touch.move = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, dy: 0 }
    } else if (!touch.turn) {
      touch.turn = { id: e.pointerId, x: e.clientX, y: e.clientY }
    }
  })
  canvas.addEventListener('pointermove', (e) => {
    if (touch.move?.id === e.pointerId) { touch.move.dx = (e.clientX - touch.move.x) / 60; touch.move.dy = (e.clientY - touch.move.y) / 60 }
    if (touch.turn?.id === e.pointerId) {
      const zScale = zoomSensitivityScale(activeZoomFov, activeBaseFov, mousePrefs.zoomSensitivity)
      turned((e.clientX - touch.turn.x) * 0.005 * zScale, -(e.clientY - touch.turn.y) * 0.005 * zScale)
      touch.turn.x = e.clientX
      touch.turn.y = e.clientY
    }
  })
  const lift = (e: PointerEvent) => { if (touch.move?.id === e.pointerId) touch.move = null; if (touch.turn?.id === e.pointerId) touch.turn = null }
  canvas.addEventListener('pointerup', lift)
  canvas.addEventListener('pointercancel', lift)
  canvas.addEventListener('lostpointercapture', lift)

  return {
    held: (code) => !movementLocks && (down.has(code) || (!top()?.text && pad.held(code))),
    turn() { const t: [number, number] = [right, up]; right = 0; up = 0; return t },
    get stick() {
      if (movementLocks) {
        stick[0] = 0
        stick[1] = 0
      } else if (touch.move) {
        const [sx, sy] = radialDeadzone(touch.move.dx, touch.move.dy, TOUCH_DEADZONE)
        stick[0] = sx
        stick[1] = sy
      } else if (pad.active) {
        stick[0] = pad.stick[0]
        stick[1] = pad.stick[1]
      } else {
        stick[0] = 0
        stick[1] = 0
      }
      return stick
    },
    get driveAxes() { return movementLocks ? null : pad.driveAxes },
    get movementBlocked() { return movementLocks > 0 },
    poll(dt: number) {
      const [gr, gu] = pad.poll(dt)
      if (gr === 0 && gu === 0) return
      const zScale = zoomSensitivityScale(activeZoomFov, activeBaseFov, mousePrefs.zoomSensitivity)
      turned(gr * zScale, gu * zScale)
    },
    get device() { return device },
    onDevice(hear) { hearers.add(hear); return () => { hearers.delete(hear) } },
    onPointerEscape(hear) { return hsm.onPointerEscape(hear) },
    rumble(telemetry: RumbleTelemetry | null) { pad.rumble(telemetry) },
    pulse(kind: RumbleImpact, intensity?: number) { pad.pulse(kind, intensity) },
    push(mode) {
      // A press held under a solid mode ends as it is covered: its owner would not hear what comes next (#383).
      if (mode.solid) { release(true); releaseAim() }
      // A terminal mode (e.g. fatal GPU loss) stays at the top so deferred imports cannot steal keys from it.
      const termAt = mode.terminal ? -1 : stack.findIndex((m) => m.terminal || (mode.under && (m.solid || m.text || m.every || m.still)))
      if (termAt >= 0) stack.splice(termAt, 0, mode)
      else stack.push(mode)
      if (mode.neutralMovement) movementLocks++
      resetForMode(mode)
      if (mode.text) { hsm.releasePointerLock(`mode:${mode.name}`); pad.stopRumble() }
      syncLookCue()
      return () => {
        const at = stack.indexOf(mode)
        if (at < 0) return
        if (aimingBy === mode) releaseAim()
        stack.splice(at, 1)
        if (mode.neutralMovement) movementLocks--
        if (pressedBy === mode) pressedBy = null
        resetForMode(mode)
        syncLookCue()
      }
    },
    live,
    has: (name) => stack.some((m) => m.name === name),
    get top() { return top()?.name ?? '' },
    get locked() { return document.pointerLockElement === canvas },
    requestLock,
    mouseLeft,
    get lookCueNeeded() { return lookCueNeeded },
    onLookCue(hear) { lookCueHearers.add(hear); return () => { lookCueHearers.delete(hear) } },
    always(code, act) {
      let set = everywhere.get(code)
      if (!set) { set = new Set(); everywhere.set(code, set) }
      set.add(act)
      return () => {
        const cur = everywhere.get(code)
        if (!cur) return
        cur.delete(act)
        if (cur.size === 0) everywhere.delete(code)
      }
    },
    use,
    tap: dispatchKey,
    press,
    secondary: () => { secondary() },
    setHasFirearm(fn) { hasFirearmFn = fn },
    turnBy: turned,
    hold(code, on) {
      if (!on) { down.delete(code); return }
      if (top()?.text) return
      down.add(code)
    },
    get thumb() { const m = touch.move; return m ? { from: [m.x, m.y] as const, at: [m.x + m.dx * 60, m.y + m.dy * 60] as const } : null },
    get stickSide() { return stickSide },
    // (A thumb already down on the stick keeps steering until it is lifted: the side is for touches that come next. #383)
    set stickSide(side) { stickSide = side },
    get sensitivity() { return mousePrefs.sensitivity },
    set sensitivity(v: number) {
      mousePrefs = { ...mousePrefs, sensitivity: clampMouseSensitivity(v) }
      saveMousePrefs(mousePrefs, storage)
    },
    get zoomSensitivity() { return mousePrefs.zoomSensitivity },
    set zoomSensitivity(v: number) {
      mousePrefs = { ...mousePrefs, zoomSensitivity: clampZoomSensitivity(v) }
      saveMousePrefs(mousePrefs, storage)
    },
    setZoomFov(zoomFovDeg: number | null, baseFovDeg = 70) {
      activeZoomFov = zoomFovDeg !== null && Number.isFinite(zoomFovDeg) && zoomFovDeg > 0 ? zoomFovDeg : null
      if (Number.isFinite(baseFovDeg) && baseFovDeg > 0) activeBaseFov = baseFovDeg
    },
    setRadio(hooks: GamepadRadioHooks | null) {
      pad.setRadio?.(hooks)
    },
  }
}
