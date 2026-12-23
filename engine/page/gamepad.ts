// Standard W3C Gamepad API support for Xbox & PlayStation DualSense controllers (#34):
// progressive analog triggers, cubic precision steering curve, right-stick camera orbit,
// vehicle & on-foot bindings, and dual-motor haptic rumble.
//
// Zero overhead when no gamepad is connected: `navigator.getGamepads()` is never called
// until a `gamepadconnected` event fires, and stops again once the last pad disconnects.
import { actions } from './actions.ts'

/** Left-stick radial/axial deadzone for standard console controllers. */
export const STICK_DEADZONE = 0.12
/** Analog trigger resting deadzone (RT/LT). */
export const TRIGGER_DEADZONE = 0.04
/** Touch thumbstick deadzone (px/60 normalized). */
export const TOUCH_DEADZONE = 0.08
/** Right-stick camera orbit speeds (radians per second at full deflection). */
const LOOK_YAW_RATE = 2.45
const LOOK_PITCH_RATE = 1.75
/** Minimum interval between continuous dual-rumble refreshes (ms). */
const RUMBLE_STEP_MS = 50

const ZERO_TURN: readonly [number, number] = [0, 0]

export interface DriveAxes {
  /** Progressive analog throttle (+1) minus brake/reverse (-1), in [-1, 1]. */
  go: number
  /** Precision-curved steering (-1 left, +1 right), in [-1, 1]. */
  turn: number
  /** Handbrake / drift intensity (A/Cross), in [0, 1]. */
  handbrake: number
  /** Boost intensity (B/Circle), in [0, 1]. */
  boost: number
  /** Rear-view look-back held (LB/L1). */
  lookBack: boolean
}

export interface RumbleTelemetry {
  /** Normalized engine RPM (0..1). */
  rpm: number
  /** Tire slip during drifts, burnouts, or brake lockups (0..1). */
  slip: number
  /** The body rubbing along a wall or another car (0..1). */
  scrape?: number
  /** Surface roughness (0..1; ~0.05 smooth asphalt, ~0.9 off-road gravel/grass). */
  rough: number
  /** Short tyre deflection over paint, rails or raised reflectors (0..1). */
  roadPulse?: number
  /** Horizontal vehicle speed (cells/s, 10 cells = 1 m). */
  speed: number
  /** Whether the vehicle's wheels are grounded. */
  grounded: boolean
  /** Whether the vehicle is actively drifting. */
  drifting: boolean
  /** Active boost intensity (0..1). */
  boost?: number
}

export type RumbleImpact = 'land' | 'shift' | 'crash'

/** What a pad asks of a menu (#382): the d-pad moves, A confirms, B backs out, Start/Menu asks for the menu. */
export type PadNav = 'up' | 'down' | 'left' | 'right' | 'accept' | 'back' | 'menu'
/** The buttons a menu may take, by the standard mapping's index. */
const NAV: readonly (readonly [number, PadNav])[] = [[12, 'up'], [13, 'down'], [14, 'left'], [15, 'right'], [0, 'accept'], [1, 'back'], [9, 'menu']]

export interface DualRumbleParams {
  startDelay?: number
  duration: number
  weakMagnitude: number
  strongMagnitude: number
}

export interface HapticActuator {
  playEffect?(type: string, params: DualRumbleParams): Promise<unknown> | unknown
  reset?(): Promise<unknown> | unknown
}

export interface GamepadTouchLike {
  readonly touchId: number
  readonly surfaceId?: number
  readonly position: readonly [number, number]
}

export interface GamepadRadioHooks {
  readonly tap: () => void
  readonly doubleTap: () => void
  readonly holdOpen: () => void
  readonly steer: (rx: number, ry: number, dt: number) => void
  readonly confirm: () => void
  readonly holdRelease: () => void
  readonly swipe: (dir: 1 | -1) => void
}

export interface GamepadLike {
  readonly index: number
  readonly connected: boolean
  readonly mapping?: string
  readonly axes: readonly number[]
  readonly buttons: readonly { readonly pressed: boolean; readonly value: number }[]
  readonly touches?: readonly GamepadTouchLike[] | null
  readonly vibrationActuator?: HapticActuator | null
}

/** Buttons guarded across mounted/on-foot transitions so held vehicle triggers don't leak into play. */
const MODE_GUARD_BUTTONS = [0, 1, 2, 3, 6, 7] as const

export interface GamepadOptions {
  /** Dispatches a single key-down press through `input`'s mode stack. */
  key?(code: string): void
  /** Triggers tool use (`input.use()`). */
  use?(): void
  /** Triggers secondary action / aim (`input.secondary()`). */
  secondary?(): void
  secondaryUp?(): void
  primary?(down: boolean): boolean
  zoom?(direction: 1 | -1): boolean
  /** Whether the player currently has a firearm equipped (X reloads instead of primary use). */
  hasFirearm?(): boolean
  /** Whether the player is currently riding/driving a vehicle (`mounted` mode). */
  isMounted?(): boolean
  /** Whether the player is near a vehicle (`beside` or `take` mode) so Y enters instead of interacting. */
  isNearVehicle?(): boolean
  /** Whether Y is held to help somebody up (places/sf/main/help-up.ts): on foot it is a key that is held only then. */
  isHelping?(): boolean
  /** Whether a text input mode is active (suppresses gamepad actions). */
  isText?(): boolean
  /** A menu button pressed (asked even in a text mode). True if a menu took it: that button then does nothing in play
   * until it is let go (A taken to confirm neither jumps nor holds the handbrake). */
  nav?(act: PadNav): boolean
  /** The pad was used this poll: a button went down or a stick left its dead zone (for the last device used). */
  touched?(): void
  /** Quick radio tuner hooks for D-pad Left tap / double-tap / hold + Right Stick & touchpad swipe. */
  radio?: GamepadRadioHooks | null
  /** Event target for `gamepadconnected` / `gamepaddisconnected` (defaults to `globalThis`). */
  target?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null
  /** Override for `navigator.getGamepads()` (for tests). */
  getGamepads?: () => readonly (GamepadLike | null)[]
  /** Override for `prefers-reduced-motion: reduce` (for tests). */
  reducedMotion?: () => boolean
  /** Clock in ms (defaults to `performance.now`). */
  now?: () => number
}

export interface GamepadController {
  /** True once a gamepad has connected and until all gamepads disconnect. */
  readonly connected: boolean
  /** True when a connected gamepad was polled with a live reading. */
  readonly active: boolean
  /** Left stick [right, back] in [-1, 1] for on-foot walking / general movement. */
  readonly stick: readonly [number, number]
  /** Full analog driving axes when a gamepad is active, or null when disconnected. */
  readonly driveAxes: DriveAxes | null
  /** Polls the connected gamepad once per frame. Returns [right, up] camera turn delta (rad). */
  poll(dt: number): readonly [number, number]
  /** Whether the gamepad is currently holding a virtual keyboard code (e.g. KeyH, Space, ShiftLeft). */
  held(code: string): boolean
  /** Continuous dual-motor haptic feedback synced to driving telemetry; null silences motors. */
  rumble(telemetry: RumbleTelemetry | null): void
  /** One-shot strong-motor impact thump (hill landings, gear upshifts, crash impacts). */
  pulse(kind: RumbleImpact, intensity?: number): void
  /** Immediately silences active vibration. */
  stopRumble(): void
  /** Updates quick radio tuner bindings at runtime. */
  setRadio?(hooks: GamepadRadioHooks | null): void
  /** Removes event listeners and silences rumble. */
  dispose(): void
}

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)

/** Axial deadzone with linear rescaling past `zone` so output starts cleanly at 0 and reaches +-1. */
export function deadzone(raw: number, zone = STICK_DEADZONE): number {
  const a = Math.abs(raw)
  if (a <= zone) return 0
  return Math.sign(raw) * Math.min(1, (a - zone) / (1 - zone))
}

/** Radial 2D deadzone: eliminates center drift without cross-axis snapping on diagonals. */
export function radialDeadzone(x: number, y: number, zone = STICK_DEADZONE): [number, number] {
  const r = Math.hypot(x, y)
  if (r <= zone) return [0, 0]
  const s = Math.min(1, (r - zone) / (1 - zone)) / r
  return [x * s, y * s]
}

/**
 * Precision cubic steering curve for Left Stick X:
 * gentle around center for highway stability, full lock at the rim for Lombard Street hairpins.
 */
export function steerCurve(raw: number, zone = STICK_DEADZONE): number {
  const n = deadzone(raw, zone)
  const a = Math.abs(n)
  return Math.sign(n) * (0.3 * a + 0.7 * a * a * a)
}

/**
 * Smooth progressive steering curve for mobile touch thumbsticks:
 * softens small thumb jitter while reaching full lock cleanly at the stick rim.
 */
export function touchSteerCurve(raw: number, zone = TOUCH_DEADZONE): number {
  const n = zone > 0 ? deadzone(raw, zone) : clamp(raw, -1, 1)
  const a = Math.abs(n)
  return Math.sign(n) * (0.35 * a + 0.65 * Math.pow(a, 2.2))
}

/** Progressive analog trigger curve for RT throttle / LT brake modulation. */
export function triggerCurve(raw: number, zone = TRIGGER_DEADZONE): number {
  const c = clamp(raw, 0, 1)
  if (c <= zone) return 0
  const t = (c - zone) / (1 - zone)
  return 0.45 * t + 0.55 * t * t
}

/** Quadratic camera look curve for smooth right-stick orbit framing and fast snaps. */
export function lookCurve(x: number, y: number, zone = 0.14): [number, number] {
  const [nx, ny] = radialDeadzone(x, y, zone)
  const m = Math.hypot(nx, ny)
  if (m === 0) return [0, 0]
  const gain = (0.3 * m + 0.7 * m * m) / m
  return [nx * gain, ny * gain]
}

const defaultGetGamepads = (): readonly (GamepadLike | null)[] => {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return []
  try { return navigator.getGamepads() as unknown as readonly (GamepadLike | null)[] } catch { return [] }
}

const defaultReducedMotion = (): () => boolean => {
  if (typeof matchMedia !== 'function') return () => false
  const mq = matchMedia('(prefers-reduced-motion: reduce)')
  return () => mq.matches
}

const btnValue = (pad: GamepadLike, index: number): number => {
  const b = pad.buttons[index]
  if (!b) return 0
  if (typeof b.value === 'number' && Number.isFinite(b.value)) return clamp(b.value, 0, 1)
  return b.pressed ? 1 : 0
}

const btnPressed = (pad: GamepadLike, index: number, threshold = 0.5): boolean => {
  const b = pad.buttons[index]
  if (!b) return false
  return Boolean(b.pressed || (typeof b.value === 'number' && b.value >= threshold))
}

const isButtonDown = (pad: GamepadLike, idx: number): boolean =>
  (idx === 6 || idx === 7) ? (btnPressed(pad, idx) || btnValue(pad, idx) > TRIGGER_DEADZONE) : btnPressed(pad, idx)

function sendDualRumble(pad: GamepadLike | null, duration: number, weak: number, strong: number): void {
  const actuator = pad?.vibrationActuator
  if (!actuator || typeof actuator.playEffect !== 'function') return
  try {
    const res = actuator.playEffect('dual-rumble', {
      startDelay: 0,
      duration: Math.max(0, Math.round(duration)),
      weakMagnitude: clamp(weak, 0, 1),
      strongMagnitude: clamp(strong, 0, 1),
    })
    if (res && typeof (res as Promise<unknown>).catch === 'function') {
      void (res as Promise<unknown>).catch(() => {})
    }
  } catch {
    // Ignore unsupported effect or blocked haptic permission in Safari / Firefox / restricted frames.
  }
}

function resetActuator(pad: GamepadLike | null): void {
  const actuator = pad?.vibrationActuator
  if (!actuator) return
  try {
    if (typeof actuator.reset === 'function') {
      const res = actuator.reset()
      if (res && typeof (res as Promise<unknown>).catch === 'function') void (res as Promise<unknown>).catch(() => {})
      return
    }
    if (typeof actuator.playEffect === 'function') sendDualRumble(pad, 0, 0, 0)
  } catch {
    // Ignore unsupported reset.
  }
}

export function gamepad(options: GamepadOptions = {}): GamepadController {
  const target = options.target === undefined ? (typeof globalThis.addEventListener === 'function' ? globalThis : null) : options.target
  const getPads = options.getGamepads ?? defaultGetGamepads
  const isReducedMotion = options.reducedMotion ?? defaultReducedMotion()
  const now = options.now ?? (() => performance.now())

  let armed = false
  let active = false
  let preferredIndex = -1
  let lastPad: GamepadLike | null = null

  const stick: [number, number] = [0, 0]
  const axes: DriveAxes = { go: 0, turn: 0, handbrake: 0, boost: 0, lookBack: false }
  const heldCodes = new Set<string>()
  const prev = new Uint8Array(18)
  /** Buttons a menu or mode transition took: nothing in play until they are let go. */
  const taken = new Uint8Array(18)
  let wasMounted: boolean | null = null
  let radioHooks: GamepadRadioHooks | null = options.radio ?? null
  let dLeftDown = false
  let dLeftHoldMs = 0
  let dLeftHoldActive = false
  let dLeftLastTapAt = -Infinity
  let padClockMs = 0
  let lastWallNowMs = now()
  const padTouches = new Map<number, { startY: number }>()

  let lastRumbleAt = -Infinity
  let pulseUntil = -Infinity
  let pendingRoad = 0
  let rumbleOn = false
  let gravelPhase = 0

  let aiming = false, firing = false
  const releaseTriggers = (aimUp: boolean, fireUp: boolean) => {
    if (aiming && aimUp) { aiming = false; options.secondaryUp?.() }
    if (firing && fireUp) { firing = false; options.primary?.(false) }
  }
  const resetInputs = () => {
    releaseTriggers(true, true)
    active = false
    stick[0] = 0; stick[1] = 0
    axes.go = 0; axes.turn = 0; axes.handbrake = 0; axes.boost = 0; axes.lookBack = false
    heldCodes.clear()
    prev.fill(0)
    taken.fill(0)
    wasMounted = null
    if (dLeftHoldActive) {
      dLeftHoldActive = false
      radioHooks?.holdRelease()
    }
    dLeftDown = false
    dLeftHoldMs = 0
    dLeftLastTapAt = -Infinity
    padTouches.clear()
  }

  const pickPad = (): GamepadLike | null => {
    const pads = getPads()
    if (!pads || !pads.length) return null
    if (preferredIndex >= 0 && preferredIndex < pads.length) {
      const p = pads[preferredIndex]
      if (p && p.connected) return p
    }
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i]
      if (p && p.connected) { preferredIndex = p.index ?? i; return p }
    }
    return null
  }

  const stopRumble = () => {
    pendingRoad = 0
    if (!rumbleOn && pulseUntil <= now()) return
    rumbleOn = false
    pulseUntil = -Infinity
    resetActuator(lastPad)
  }

  const onConnect = (e: Event) => {
    const gp = (e as Event & { gamepad?: GamepadLike }).gamepad
    if (gp && typeof gp.index === 'number') preferredIndex = gp.index
    armed = true
  }

  const onDisconnect = (e: Event) => {
    const gp = (e as Event & { gamepad?: GamepadLike }).gamepad
    if (gp && gp.index === preferredIndex) { preferredIndex = -1; resetInputs() }
    stopRumble()
    const remaining = pickPad()
    if (!remaining) {
      armed = false
      lastPad = null
      resetInputs()
    } else {
      lastPad = remaining
    }
  }

  target?.addEventListener('gamepadconnected', onConnect)
  target?.addEventListener('gamepaddisconnected', onDisconnect)

  return {
    get connected() { return armed },
    get active() { return armed && active },
    get stick() { return stick },
    get driveAxes() { return armed && active ? axes : null },

    poll(dt) {
      if (!armed) return ZERO_TURN
      const pad = pickPad()
      if (!pad) {
        if (active) { stopRumble(); resetInputs() }
        lastPad = null
        return ZERO_TURN
      }
      lastPad = pad
      active = true

      const step = clamp(dt, 0, 0.1)
      const wallNow = now()
      const elapsedMs = Math.max(step * 1000, Math.max(0, wallNow - lastWallNowMs))
      lastWallNowMs = wallNow
      padClockMs += elapsedMs
      gravelPhase += step
      const text = options.isText?.() ?? false
      const mounted = options.isMounted?.() ?? false

      // The menu's buttons first, text mode or not (B backs out of the Make bar too): one a menu takes is not play's
      // until it is let go. (Read before the edges below, which keep `prev`.)
      let used = false
      for (let i = 0; i < pad.buttons.length && i < prev.length; i++) if (btnPressed(pad, i) && !prev[i]) used = true
      for (let i = 0; i < taken.length; i++) if (taken[i] && !isButtonDown(pad, i)) taken[i] = 0
      if (wasMounted === null) {
        wasMounted = mounted
      } else if (mounted !== wasMounted) {
        wasMounted = mounted
        for (let i = 0; i < MODE_GUARD_BUTTONS.length; i++) {
          const idx = MODE_GUARD_BUTTONS[i]
          if (isButtonDown(pad, idx)) taken[idx] = 1
        }
      }
      if (options.nav) for (const [idx, act] of NAV) if (btnPressed(pad, idx) && !prev[idx] && options.nav(act)) taken[idx] = 1
      const free = (idx: number) => taken[idx] === 0

      // Quick Radio Tuner: D-pad Left hold + Right Stick steer + X/A confirm + touchpad swipe.
      let eRadioConfirm = false
      if (radioHooks && !text) {
        const leftHeld = btnPressed(pad, 14) && free(14)
        if (leftHeld) {
          if (!dLeftDown) {
            dLeftDown = true
            dLeftHoldMs = 0
            dLeftHoldActive = false
          } else {
            dLeftHoldMs += elapsedMs
            if (!dLeftHoldActive && dLeftHoldMs >= 220) {
              dLeftHoldActive = true
              radioHooks.holdOpen()
            }
          }
          if (dLeftHoldActive) {
            const [srx, sry] = radialDeadzone(pad.axes[2] ?? 0, pad.axes[3] ?? 0, STICK_DEADZONE)
            radioHooks.steer(srx, sry, step)
            const aPressed = btnPressed(pad, 0) && !prev[0] && free(0)
            const xPressed = btnPressed(pad, 2) && !prev[2] && free(2)
            if (aPressed || xPressed) {
              eRadioConfirm = true
              if (aPressed) taken[0] = 1
              if (xPressed) taken[2] = 1
            }
          }
        } else if (dLeftDown) {
          const wasHold = dLeftHoldActive
          dLeftDown = false
          dLeftHoldActive = false
          dLeftHoldMs = 0
          if (wasHold) {
            radioHooks.holdRelease()
          } else if (free(14)) {
            if (padClockMs - dLeftLastTapAt <= 340) {
              dLeftLastTapAt = -Infinity
              radioHooks.doubleTap()
            } else {
              dLeftLastTapAt = padClockMs
              radioHooks.tap()
            }
          }
        }
        if (eRadioConfirm) radioHooks.confirm()

        const touches = pad.touches
        if (touches && touches.length > 0) {
          const activeIds = new Set<number>()
          for (let i = 0; i < touches.length; i++) {
            const t = touches[i]
            activeIds.add(t.touchId)
            const y = t.position?.[1] ?? 0
            const rec = padTouches.get(t.touchId)
            if (!rec) {
              padTouches.set(t.touchId, { startY: y })
            } else {
              const dy = y - rec.startY
              if (dy <= -0.22) {
                rec.startY = y
                radioHooks.swipe(1)
              } else if (dy >= 0.22) {
                rec.startY = y
                radioHooks.swipe(-1)
              }
            }
          }
          for (const id of Array.from(padTouches.keys())) {
            if (!activeIds.has(id)) padTouches.delete(id)
          }
        } else if (padTouches.size > 0) {
          padTouches.clear()
        }
      } else {
        if (dLeftHoldActive) {
          dLeftHoldActive = false
          radioHooks?.holdRelease()
        }
        dLeftDown = false
        dLeftHoldMs = 0
        if (padTouches.size > 0) padTouches.clear()
      }

      // Left stick: smooth radial deadzone for on-foot walking, cubic precision curve for vehicle steering.
      const lxRaw = pad.axes[0] ?? 0
      const lyRaw = pad.axes[1] ?? 0
      const [lx, ly] = radialDeadzone(lxRaw, lyRaw, STICK_DEADZONE)
      if (lx !== 0 || ly !== 0 || Math.hypot(pad.axes[2] ?? 0, pad.axes[3] ?? 0) > 0.3) used = true
      if (used) options.touched?.()
      if (text) {
        stick[0] = 0; stick[1] = 0
      } else {
        stick[0] = lx
        stick[1] = ly
      }

      // Analog triggers (RT = 7 throttle, LT = 6 brake/reverse) & steering curve.
      const rt = !free(7) ? 0 : triggerCurve(btnValue(pad, 7))
      const lt = !free(6) ? 0 : triggerCurve(btnValue(pad, 6))
      const handbrake = !free(0) ? 0 : btnValue(pad, 0) > 0.08 ? btnValue(pad, 0) : (btnPressed(pad, 0) ? 1 : 0)
      const boost = !free(1) ? 0 : btnValue(pad, 1) > 0.08 ? btnValue(pad, 1) : (btnPressed(pad, 1) ? 1 : 0)
      const lookBack = btnPressed(pad, 4)

      if (text) {
        axes.go = 0; axes.turn = 0; axes.handbrake = 0; axes.boost = 0; axes.lookBack = false
      } else {
        axes.go = clamp(rt - lt, -1, 1)
        axes.turn = steerCurve(lxRaw, STICK_DEADZONE)
        axes.handbrake = handbrake
        axes.boost = boost
        axes.lookBack = lookBack
      }

      // Held virtual keys (cleared and recomputed cleanly each poll).
      heldCodes.clear()
      if (!text) {
        if (mounted) {
          if (btnPressed(pad, 10)) heldCodes.add(actions.codeOf('horn'))                  // L3: horn
          if (btnPressed(pad, 1) && free(1)) heldCodes.add(actions.codeOf('sprint'))      // B/Circle: boost
        } else {
          if (btnPressed(pad, 0) && free(0)) heldCodes.add(actions.codeOf('jump'))        // A/Cross: jump / fly up
          if (btnPressed(pad, 1) && free(1)) heldCodes.add(actions.codeOf('crouch'))      // B/Circle: crouch / fly down
          if (btnPressed(pad, 10)) heldCodes.add(actions.codeOf('sprint'))                // L3: sprint
          if (btnPressed(pad, 3) && options.isHelping?.()) heldCodes.add(actions.codeOf('vehicle')) // Y/Triangle: helping somebody up
        }
        // D-pad left: quick radio tuner when bound, else rewind. #382 #1383
        if (!radioHooks && btnPressed(pad, 14) && free(14)) heldCodes.add(actions.codeOf('rewind'))
      }

      // Rising-edge button triggers.
      const pressedNow = (idx: number) => btnPressed(pad, idx)
      const edge = (idx: number): boolean => {
        const down = pressedNow(idx) ? 1 : 0
        const fired = down === 1 && prev[idx] === 0
        prev[idx] = down
        return fired && !text && free(idx)
      }

      const fireKey = (code: string) => options.key?.(code)
      const fireUse = () => options.use?.()
      releaseTriggers(mounted || text || !pressedNow(6), mounted || text || (!pressedNow(7) && !pressedNow(5)))

      const eA = edge(0)
      const eB = edge(1)
      const eX = edge(2)
      const eY = edge(3)
      const eLB = edge(4)
      const eRB = edge(5)
      const eLT = edge(6)
      const eRT = edge(7)
      const eSelect = edge(8)
      edge(9)
      edge(10)
      const eR3 = edge(11)
      const eUp = edge(12)
      const eDown = edge(13)
      const eLeft = edge(14)
      const eRight = edge(15)

      // Enter/exit vehicle when mounted or near a vehicle; otherwise interact (Y/Triangle)
      if (eY) fireKey(actions.codeOf(mounted || options.isNearVehicle?.() ? 'vehicle' : 'interact'))
      // Driver seat / camera view (R3 -> cameraView)
      if (eR3) fireKey(actions.codeOf('cameraView'))
      // Process L2 first so a simultaneous D-pad press adjusts zoom on the first frame.
      if (!mounted && eLT) { aiming = true; options.secondary?.() }
      if (eUp && (mounted || !options.zoom?.(1))) fireKey(actions.codeOf('phone'))
      // Map (View/Share -> map)
      if (eSelect) fireKey(actions.codeOf('map'))
      // Time / Quick Radio Tuner (D-pad left -> radio tuner when bound, else rewind)
      if (!radioHooks && eLeft) fireKey(actions.codeOf('rewind'))

      if (mounted) {
        // Cycle chase camera (RB/R1 or D-pad Down -> cameraDrive)
        if (eRB || eDown) fireKey(actions.codeOf('cameraDrive'))
        // Repair vehicle (D-pad Right -> vehicleAction)
        if (eRight) fireKey(actions.codeOf('vehicleAction'))
        // Car radio / hover roll (X/Square -> radio)
        if (eX) fireKey(actions.codeOf('radio'))
      } else {
        // On-foot jump / canopy (A/Cross -> jump)
        if (eA) fireKey(actions.codeOf('jump'))
        // On-foot crouch / descend (B/Circle -> crouch)
        if (eB) fireKey(actions.codeOf('crouch'))
        // Reload equipped firearm (X/Square -> reload) or primary tool use
        if (eX) {
          if (options.hasFirearm?.()) fireKey(actions.codeOf('reload'))
          else if (!eRT && !eRB) fireUse()
        }
        // Tool use (RT/R2 or RB/R1)
        if ((eRT || eRB) && !firing) {
          firing = options.primary?.(true) ?? false
          if (!firing) fireUse()
        }
        // Walk/fly toggle (D-pad Down -> fly)
        if (eDown && !options.zoom?.(-1)) fireKey(actions.codeOf('fly'))
        // Quick menu (D-pad Right -> quickMenu)
        if (eRight) fireKey(actions.codeOf('quickMenu'))
        // Tool wheel (LB/L1): opens it, and again picks what is marked (play-hud.ts `TOOL_WHEEL`; a pad sends no key up to hold Tab by)
        if (eLB) fireKey('ToolWheel')
      }

      // Right stick camera orbit.
      if (text || dLeftHoldActive) return ZERO_TURN
      const [rx, ry] = lookCurve(pad.axes[2] ?? 0, pad.axes[3] ?? 0)
      if (rx === 0 && ry === 0) return ZERO_TURN
      return [rx * LOOK_YAW_RATE * step, -ry * LOOK_PITCH_RATE * step]
    },

    held(code) {
      return armed && heldCodes.has(code)
    },

    rumble(t) {
      if (!armed) return
      if (!t || isReducedMotion()) {
        stopRumble()
        return
      }
      const pad = lastPad
      if (!pad?.vibrationActuator?.playEffect) return
      // Paint can rise and fall between 50 ms actuator refreshes. Keep
      // the peak independently of the sound envelope until this pad takes it.
      pendingRoad = t.grounded && t.speed > 8 ? Math.max(pendingRoad, clamp(t.roadPulse ?? 0, 0, 1)) : 0
      const ts = now()
      if (ts < pulseUntil) return
      if (ts - lastRumbleAt < RUMBLE_STEP_MS) return

      // Subtle high-frequency engine purr scaling with RPM.
      const speedNorm = clamp(t.speed / 180, 0, 1)
      const rpmPurr = (t.speed > 4 || t.rpm > 0.35) ? clamp((t.rpm - 0.22) * 0.16, 0, 0.14) : 0
      // Tire slip scrub during drifts, burnouts, and hard lockups.
      const slipWeak = t.grounded ? clamp(t.slip * (t.drifting ? 0.52 : 0.34), 0, 0.58) : 0
      const slipStrong = t.grounded && t.drifting ? clamp(t.slip * 0.22, 0, 0.24) : 0
      // Crisp off-road gravel / dirt texture buzz when driving off asphalt.
      const offroad = t.grounded && t.rough > 0.5 && t.speed > 10
      const gravelFactor = offroad ? clamp((t.rough - 0.4) * 1.4, 0, 1) * clamp(t.speed / 95, 0.2, 1) : 0
      const gravelWeak = gravelFactor * (0.24 + 0.10 * Math.sin(gravelPhase * 34))
      const gravelStrong = gravelFactor * (0.14 + 0.08 * Math.sin(gravelPhase * 19))
      // Subtle high-energy boost hum.
      const boostHum = clamp((t.boost ?? 0) * 0.16, 0, 0.16)

      const pulse = pendingRoad, scrape = clamp(t.scrape ?? 0, 0, 1)
      pendingRoad = 0
      const weak = clamp(0.38 * pulse + rpmPurr + slipWeak + gravelWeak + boostHum + 0.5 * scrape, 0, 1)
      const strong = clamp(0.15 * pulse + slipStrong + gravelStrong + 0.22 * scrape + speedNorm * (t.rough > 0.25 && t.grounded ? 0.04 : 0), 0, 1)

      if (weak < 0.015 && strong < 0.015) {
        if (rumbleOn) {
          rumbleOn = false
          lastRumbleAt = ts
          resetActuator(pad)
        }
        return
      }

      rumbleOn = true
      lastRumbleAt = ts
      sendDualRumble(pad, 90, weak, strong)
    },

    pulse(kind, intensity = 0.7) {
      if (!armed || isReducedMotion()) return
      const pad = lastPad
      if (!pad?.vibrationActuator?.playEffect) return
      const k = clamp(intensity, 0.1, 1)
      let duration: number, weak: number, strong: number
      if (kind === 'crash') {
        duration = 180 + k * 120
        strong = 0.45 + k * 0.55
        weak = 0.30 + k * 0.40
      } else if (kind === 'land') {
        duration = 130 + k * 80
        strong = 0.35 + k * 0.55
        weak = 0.15 + k * 0.25
      } else {
        // 'shift': crisp gear upshift kick
        duration = 70
        strong = 0.22 + k * 0.20
        weak = 0.12 + k * 0.12
      }
      const ts = now()
      rumbleOn = true
      lastRumbleAt = ts
      pulseUntil = ts + duration * 0.85
      sendDualRumble(pad, duration, weak, strong)
    },

    stopRumble,

    setRadio(hooks) {
      radioHooks = hooks
      if (!hooks && dLeftHoldActive) {
        dLeftHoldActive = false
        dLeftDown = false
        dLeftHoldMs = 0
      }
    },

    dispose() {
      stopRumble()
      target?.removeEventListener('gamepadconnected', onConnect)
      target?.removeEventListener('gamepaddisconnected', onDisconnect)
      armed = false
      lastPad = null
      resetInputs()
    },
  }
}
