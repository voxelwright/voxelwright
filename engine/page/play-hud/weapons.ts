// Weapon wheel slots, key dispatch, aim reticle helpers, SVG glyphs, and cached layout reads (#1500).
import type { KeyEventLike } from "../../runtime/app-hsm.ts"
import type { Offer } from "../link.ts"
import { actions } from "../actions.ts"
import { PEDAL_ICONS } from "../pedal-icons.ts"
import { RADIO_WAVE } from "../radio-tuner.ts"
import { TOOL_ICONS } from "../radial.ts"
import type { HudModeId, ShooterTelemetry, ZoomStage } from "../hud-shell.ts"

/** The code a pad's LB sends (gamepad.ts): it opens the tool wheel, and again picks, with no key to hold. */
export const TOOL_WHEEL = 'ToolWheel'
/** How long Tab is held before the tool wheel comes; let go sooner, it is a tap (the quick swap). */
export const TAB_HOLD_MS = 180
/** Tools in the opt-in Experimental weapon wheel slot (hidden unless enabled in Settings). */
export const EXPERIMENTAL_TOOLS: ReadonlySet<string> = new Set(['Wand', 'Torch'])
/** Non-weapon tools that target screen center (`march.pick(view)`) and keep the center aiming dot visible (#1269). */
export const AIMED_SPELL_TOOLS: ReadonlySet<string> = new Set(['Fireball', 'Torch'])

/** Handles a keydown while the radial weapon wheel's `choosing` mode is on top of the input stack. */
export function handleWheelKey(
  code: string,
  e: Pick<KeyboardEvent, 'preventDefault' | 'repeat' | 'shiftKey'>,
  ops: {
    readonly byHold: boolean
    readonly isPad: boolean
    readonly count: number
    readonly hasSlot: (slot: number) => boolean
    readonly ensureMarked: () => void
    readonly point: (slot: number) => void
    readonly step: (delta: number) => void
    readonly cycle: (delta: number) => void
    readonly close: (pick?: boolean) => void
  },
): boolean {
  // (Opened by the keys, toolWheel goes round the wedges and stays in the wheel: the one focused is always the one marked,
  // which Enter picks. Held open by toolWheel, toolWheel is the hold's: its letting go picks.)
  if (actions.matches('toolWheel', code)) {
    e.preventDefault()
    if (!e.repeat && !ops.byHold) ops.step(e.shiftKey ? -1 : 1)
    return true
  }
  if (e.repeat) return true
  // 1 to 8: the slot of that number (an empty one is no choice).
  const d = /^Digit([1-8])$/.exec(code)
  const pickSlot = d ? Number(d[1]) - 1 : -1
  if (pickSlot >= 0 && pickSlot < ops.count && ops.hasSlot(pickSlot)) { ops.point(pickSlot); ops.close(true); return true }
  // A pad's d-pad is the arrows here (input.ts `nav`): left and right go through the marked slot's tools, up
  // and down through the slots.
  if (ops.isPad && (code === 'ArrowRight' || code === 'ArrowLeft')) { ops.ensureMarked(); ops.cycle(code === 'ArrowRight' ? 1 : -1); return true }
  if (code === 'ArrowRight' || code === 'ArrowDown') { ops.step(1); return true }
  if (code === 'ArrowLeft' || code === 'ArrowUp') { ops.step(-1); return true }
  // interact / wand go through the tools of the wedge marked, in place.
  if (actions.matches('interact', code) || actions.matches('wand', code)) { ops.cycle(actions.matches('interact', code) ? 1 : -1); return true }
  // A pad's LB again takes what is marked; nothing marked, the wheel goes as it was.
  if (code === TOOL_WHEEL) { ops.close(true); return true }
  if (actions.matches('jump', code)) { e.preventDefault(); return true }
  // (Not Jump: by touch the key that jumps sends one, and a jump is not a choice.) Enter picks what is marked;
  // with nothing marked it puts the wheel away as it was.
  if (code === 'Enter') { e.preventDefault(); ops.close(true); return true }
  // Mark Escape handled so the window listener in realm-ui.ts does not also open the Settings console (#1330).
  if (code === 'Escape') { e.preventDefault(); ops.close(false); return true }
  return true
}

/** True when the player's equipped state needs a center targeting reticle (weapon, wand, or screen-center aimed spell). */
export function hasAimReticle(opts: {
  readonly shooterActive?: boolean
  readonly hasWeapon?: boolean
  readonly wandHeld?: boolean
  readonly toolName?: string | null
}): boolean {
  return Boolean(
    opts.shooterActive ||
    opts.hasWeapon ||
    opts.wandHeld ||
    (opts.toolName && AIMED_SPELL_TOOLS.has(opts.toolName)),
  )
}
/**
 * The weapon wheel's eight slots (#1330, owner-locked December 10, 2026), clockwise from 12:00 in four arcs: heavy
 * primaries on top, sidearms right, close quarters at the bottom, utility and toys left. Numbered 1 to 8 for direct equip.
 */
export const WEAPON_SLOTS = ['Longarm I', 'Longarm II', 'Sidearm I', 'Sidearm II', 'Fists', 'Melee', 'Throw', 'Fun'] as const
/** The slot of bare hands: choosing it holsters what is in hand. */
export const FISTS_SLOT = 4
/** A slot with nothing in it (no tool of the realm's goes there). */
export const NONE = -2
/** Which slot each tool goes in (0-based). A tool not named here goes in Fun; within a slot tools keep the realm's order. */
const SLOT_OF: Readonly<Record<string, number>> = {
  // 1. Longarm I: rifles and shotguns.
  AK47: 0, Rifle: 0,
  // 2. Longarm II: the sniper and the heavy tubes.
  AWP: 1, Rocket: 1, Cannon: 1,
  // 3. Sidearm I: pistols and the laser.
  '6.7 Pistol': 2, 'Deagle .50': 2, Laser: 2,
  // 4. Sidearm II: the one-handed SMG.
  'Mac-10': 3,
  // 6. Melee: blades, the Cleave and the hammer.
  Lightsaber: 5, Cleave: 5, Cutter: 5, Hammer: 5,
  // 7. Throw: charges, bricks and the hook.
  Charge: 6, 'Big charge': 6, Brick: 6, Grapple: 6,
  // 8. Fun: spells and sandbox toys (the Experimental Wand and Torch too).
  Fireball: 7, Torch: 7, Wand: 7, Tennis: 7,
}
/** The slot (0-based) a tool goes in. */
export function weaponSlotOf(name: string): number {
  return SLOT_OF[name] ?? WEAPON_SLOTS.length - 1
}
/** The wheel's slots as lists of tool indices (`allowed` leaves out tools the player has not switched on); Fists holds -1, holstered. */
export function slotGroups(tools: readonly string[], allowed: (i: number) => boolean = () => true): number[][] {
  const groups = WEAPON_SLOTS.map(() => [] as number[])
  groups[FISTS_SLOT].push(-1)
  tools.forEach((t, i) => { if (allowed(i)) groups[weaponSlotOf(t)].push(i) })
  return groups
}

export const HUDS = ['wheel', 'context', 'quiet'] as const
/** The keys that move the body, let go while a tool is chosen. */
export const MOVES = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight', 'Space', 'KeyC', 'ControlLeft', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']
export type HudMode = (typeof HUDS)[number]
export interface Box { left: number; top: number; right: number; bottom: number }
export type Kit = { adopt(root?: Element): void; refresh?(el: Element): void }

export interface QuickMenuActions {
  summonCar?: () => unknown
  canSummonCar?: () => boolean
  repairCar?: () => unknown
  canRepairCar?: () => boolean
  toggleRain?: () => void
  stepHour?: (deltaHours: number) => void
  openSettings?: () => void
  openPhone?: () => void
}

export interface PlayHud {
  /** Which way the controls are had. */
  readonly mode: HudMode
  /** Resolved declarative HUD mode from `hud-shell.ts` (`'foot'`, `'shooter'`, `'drive'`, etc.). */
  readonly hudMode: HudModeId
  /** Where the body is on the screen now (CSS px, a box round its every corner, the canopy's too while one is open), or null when it is not seen. */
  body(): Box | null
  /** The same in parts: the figure, and under a canopy its lines and its dome. Nothing may be over any of them. */
  parts(): Box[]
  /** The wheel of tools (wheel only): whether it is open, and opens or closes it. */
  readonly choosing: boolean
  choose(open: boolean): void
  /** The emote wheel (#1968): whether it is open, and opens or closes it. `choosing` is true for it as for the tools' wheel. */
  readonly emotesOpen: boolean
  emotes(open: boolean): void
  /** Puts away what is in hand. A body does nothing else (`Me.emote`, `Me.sit`) while it holds a tool: the frame after, the emote is over. */
  holster(): void
  /** Whether the GTA-style quick world & sandbox menu is open, and opens/closes/toggles it. */
  readonly quickMenuOpen: boolean
  quickMenu(open?: boolean): void
  setQuickMenuActions(next: QuickMenuActions): void
  /** Enables or disables the opt-in Experimental weapon wheel slot (Wand, Torch). */
  setExperimental(enabled: boolean): void
  /** Whether the opt-in Experimental weapon wheel slot is currently enabled. */
  readonly experimentalEnabled: boolean
  /** Feeds live firearm telemetry (spread, ammo, zoom, accuracy) from `main.ts` / `#863`. */
  setShooter(telemetry: ShooterTelemetry | null): void
  /** Updates opt-in hitmarker preference (off by default). */
  setHitmarkers(enabled: boolean): void
  /** Flashes a brief hitmarker tick on confirmed hits (no-op unless hitmarkers are enabled). */
  flashHitmarker(headshot?: boolean): void
  /** Current shooter HUD snapshot for tests and Studio inspection. */
  readonly shooterState: {
    readonly hudMode: HudModeId
    readonly reticle: 'dot' | 'cross' | 'scope' | 'none'
    readonly gapPx: number
    readonly zoomStage: ZoomStage
    readonly hitmarkersEnabled: boolean
    readonly reloading: boolean
    readonly reloadProgress: number
  }
}

export const JUMP_SVG = '<svg class="hud-ic ic-jump" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 15V5"/><path d="M5.5 9.5L10 5l4.5 4.5"/></svg>'
export const CHUTE_SVG = '<svg class="hud-ic ic-chute" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5a7 7 0 0 1 14 0H3z"/><path d="M4.5 10.5L10 16.5l5.5-6"/><path d="M10 10.5v6"/></svg>'
/** An open hand, waving. */
export const EMOTE_SVG = '<svg class="hud-ic ic-emote" viewBox="0 0 20 20" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.2 11.2V6.1a1.1 1.1 0 0 1 2.2 0v3.6-5a1.1 1.1 0 0 1 2.2 0v5-4a1.1 1.1 0 0 1 2.2 0v4.6-2.4a1.1 1.1 0 0 1 2.2 0v4.4c0 3-1.9 5.2-4.7 5.2-2 0-3.3-.9-4.3-2.6l-2.2-3.6a1.1 1.1 0 0 1 1.8-1.2z"/><path d="M15.6 2.4c1 .6 1.7 1.4 2.1 2.5M2.9 7.2c-.2-1.3.1-2.5.8-3.6"/></svg>'
export const FLY_SVG = '<svg class="hud-ic ic-fly" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 13c2.5-5 6-7.5 15-8-1.8 4.2-4.8 7-9.2 7.5"/><path d="M7.5 12.5L5 16.5"/></svg>'
export const WALK_SVG = '<svg class="hud-ic ic-walk" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.5" cy="4.2" r="1.6"/><path d="M10 6.5l-1 4.5-2.8 5"/><path d="M9.5 10l2.8 2 1.2 4"/><path d="M7 9l3.2-1.5 2.8 1.5"/></svg>'
export const DOWN_SVG = '<svg class="hud-ic" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 5v10"/><path d="M5.5 10.5L10 15l4.5-4.5"/></svg>'
export const SHOOT_SVG = '<svg class="hud-ic ic-shoot" viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4.5c2.2 0 4.5 2.3 4.5 4.5l-6.8 6.8-4.5-4.5z" fill="currentColor" fill-opacity="0.22"/><path d="M14.5 4.5c2.2 0 4.5 2.3 4.5 4.5l-6.8 6.8-4.5-4.5z"/><path d="M6.2 12.8l4.5 4.5-2.2 2.2-4.5-4.5z" fill="currentColor"/><path d="M17.5 3.5l3-1M20 7.5l2.5-.5M16 1l.5-0.5" opacity="0.72"/></svg>'
export const RELOAD_SVG = '<svg class="hud-ic ic-reload" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.5 7.5A6 6 0 1 0 16 12"/><path d="M16 4v3.8h-3.8"/><path d="M10 7.5v5" stroke-width="2.1"/></svg>'
export const AIM_SVG = '<svg class="hud-ic ic-aim" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="5.5"/><path d="M10 2v3M10 15v3M2 10h3M15 10h3"/><circle cx="10" cy="10" r="1.2" fill="currentColor" stroke="none"/></svg>'
export const GEAR_SVG = '<svg class="hud-ic ic-gear" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M12 2.8l1.6 2.4 2.8-.8.6 2.9 2.8.9-.9 2.8 2.3 1.9-2.3 1.9.9 2.8-2.8.9-.6 2.9-2.8-.8L12 21.2l-1.6-2.4-2.8.8-.6-2.9-2.8-.9.9-2.8L2.8 12l2.3-1.9-.9-2.8 2.8-.9.6-2.9 2.8.8z"/></svg>'
export const DRIVE_ICONS: Record<string, string> = {
  ...PEDAL_ICONS,
  horn: '<svg class="hud-ic" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5h3.2L12 5v10l-5.3-3.5H3.5z"/><path d="M15 7.5a3.5 3.5 0 0 1 0 5"/><path d="M17 5.5a6.5 6.5 0 0 1 0 9" opacity="0.6"/></svg>',
  cam: '<svg class="hud-ic" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5h3.6L8.8 6h6.4l1.7 2.5h3.6v10H3.5z"/><circle cx="12" cy="13.3" r="3.4"/></svg>',
  seat: '<svg class="hud-ic" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="6.5"/><circle cx="10" cy="10" r="1.6"/><path d="M4 9.5h4.4M11.6 9.5H16M10 11.6V16"/></svg>',
  // (Exit: an open car door and the arrow out of it, ref 54.)
  leave: '<svg class="hud-ic ic-exit" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 19.5V9.6L9 4.5h6.5v15z"/><path d="M4 10h11.5"/><path d="M12 14h1.6"/><path d="M15.5 12.5h6M18.8 9.8l2.7 2.7-2.7 2.7"/></svg>',
  // (Radio: the live waveform, |||: its bars move while music plays, #1333.)
  radio: RADIO_WAVE,
  repair: '<svg class="hud-ic" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 3.8a3.8 3.8 0 0 0-4.9 4.9L4 13.3a1.6 1.6 0 1 0 2.3 2.3l4.6-4.6a3.8 3.8 0 0 0 4.9-4.9l-2.1 2.1-2.3-2.3 2.1-2.1z"/></svg>',
  lights: '<svg class="hud-ic" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 6a4 4 0 0 0 0 8H11V6H9.5z"/><path d="M13.5 7l3.5-1M13.5 10H17.5M13.5 13l3.5 1"/></svg>',
  rear: '<svg class="hud-ic" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 8.5L3 11l2.5 2.5"/><path d="M3.5 11h9a3.5 3.5 0 0 0 0-7H9"/></svg>',
}
export const toolSvg = (toolName: string) => {
  const path = TOOL_ICONS[toolName]
  return path
    ? `<svg class="tool-ic" viewBox="0 0 64 32" aria-hidden="true">${path}</svg>`
    : `<span class="tool-glyph" aria-hidden="true">${toolName.slice(0, 1).toUpperCase()}</span>`
}



/**
 * A value read off the page's computed style, kept until the window's size, turn or full screen changes (#974): a read in
 * a frame makes the browser bring every pending style change up to date there and then, on the page's thread.
 */
export function keptRead<T>(read: () => T, win: Pick<EventTarget, 'addEventListener'> = globalThis, doc: Pick<EventTarget, 'addEventListener'> | undefined = globalThis.document): () => T {
  let kept: { v: T } | null = null
  const drop = () => { kept = null }
  win.addEventListener('resize', drop)
  win.addEventListener('orientationchange', drop)
  doc?.addEventListener('fullscreenchange', drop)
  return () => (kept ??= { v: read() }).v
}

/**
 * Caches a DOM layout read keyed by a state signature string, invalidated on window resize, orientation change,
 * fullscreen change, explicit `invalidate()`, or once `maxAgeMs` elapses (default 500 ms) so steady-state frames
 * while contextual cues are visible perform zero synchronous reflows (#1491).
 */
export function cachedLayoutRead<T>(
  read: () => T,
  maxAgeMs = 500,
  win: Pick<EventTarget, 'addEventListener'> = globalThis,
  doc: Pick<EventTarget, 'addEventListener'> | undefined = globalThis.document,
) {
  let kept: { key: string; at: number; v: T } | null = null
  const invalidate = () => { kept = null }
  win.addEventListener('resize', invalidate)
  win.addEventListener('orientationchange', invalidate)
  doc?.addEventListener('fullscreenchange', invalidate)
  return {
    get(key: string, now: number): T {
      if (kept && kept.key === key && now - kept.at < maxAgeMs) return kept.v
      const v = read()
      kept = { key, at: now, v }
      return v
    },
    invalidate,
  }
}

