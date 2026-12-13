// The game's controls in play (#450, issue owner's words of November 21): what is over the picture while someone walks,
// falls and flies, kept off their own body. Three ways to have them, side by side until the owner picks one
// (`?hud=wheel|context|quiet`). The wheel is what a page with no switch has, and any other `?hud=` (the old `classic`,
// removed in #255: nobody kept it up, and its keys lay on one another) gets the wheel too.
// The rules they follow, and where each came from, are in .agents/skills/game-hud.
//
//   wheel     At rest on a desk: the weapon pod top right (the tool in hand, its magazine and picture; gone when
//             holstered) and, by touch, the thumb's keys. Tab held opens the eight-slot wheel over the middle of the
//             picture (radial.ts, #1330: `WEAPON_SLOTS`, a tool's slot by `SLOT_OF`) and letting go picks the slot the
//             mouse points at. Tools of one slot are gone through in place with Q / E, the mouse's wheel, a pad's
//             d-pad or the hub's arrows. 1 to 8 take a slot's tool straight away (again: its next). A tap of Tab
//             holsters or draws again, without opening the wheel. The pod, clicked or Enter, opens it for the numbers,
//             the arrows, Tab and Enter; Escape leaves it as it was. A pad's LB opens and picks. By touch a tap on the
//             tool's key opens it for a tap on a slot, and a slide from the key onto a slot picks where it is let go.
//             While it is open the world behind it blurs and a single-player world slows (`wheelTimeScale`). While the
//             picture holds the pointer the corner keys step away; by touch the thumb's keys dim when no thumb has been
//             down for five seconds.
//   context   At rest: what can be done now. On a desk the tools stand in a column down the right edge, and Tab and the
//             mouse's wheel go to the next; by touch the tool's key does. Nothing hides itself.
//   quiet     At rest: nothing but the picture. While the pointer is held by the picture every control is put away;
//             let go of it (Esc), or touch the screen, and they come back. A tool chosen shows its bank a moment.
//
// In all three: by touch the thumb's keys stand in one column at the right edge, Use in the corner, and the tool's key
// at the top; the stick is not drawn until a thumb is down, and is drawn where that thumb is unless that is over the
// body (the thumb is the mark then). What the help card said comes as a cue beside the body when it is of use: the
// parachute while falling, flying while stood still and never flown. The place's name shows on arrival. Nothing is
// ever laid over the body's parts (`parts()`, which test/sf-hud.mjs reads against every element of the page).
import { PEDAL_ICONS } from './pedal-icons.ts'
import { actions, formatKeyCode } from './actions.ts'
import { getActiveAppHsm, type KeyEventLike } from './runtime/app-hsm.ts'
import type { Hands } from './hands.ts'
import { activeHudMode, hudZoom, loadExperimentalTools, watchHudScale, loadShooterPrefs, scopeZoomFactor, spreadToCrosshairGapPx, type HudModeId, type ShooterTelemetry, type ZoomStage } from './hud-shell.ts'
import { PAD, type Input } from './input.ts'
import type { Offer } from './link.ts'
import type { Me } from './person.ts'
import { CHUTE } from './people.ts'
import { radial, TOOL_ICONS, toolIcon } from './radial.ts'
import { save } from './save.ts'
import { cue as kitCue } from '../kit/src/core/sound.js'
import { placeEnterKey } from './hud-enter.ts'
import { RADIO_WAVE } from './radio-tuner.ts'

/** The code a pad's LB sends (gamepad.ts): it opens the tool wheel, and again picks, with no key to hold. */
export const TOOL_WHEEL = 'ToolWheel'
/** How long Tab is held before the tool wheel comes; let go sooner, it is a tap (the quick swap). */
const TAB_HOLD_MS = 180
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
const NONE = -2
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
const MOVES = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight', 'Space', 'KeyC', 'ControlLeft', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']
export type HudMode = (typeof HUDS)[number]
export interface Box { left: number; top: number; right: number; bottom: number }
type Kit = { adopt(root?: Element): void; refresh?(el: Element): void }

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

const JUMP_SVG = '<svg class="hud-ic ic-jump" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 15V5"/><path d="M5.5 9.5L10 5l4.5 4.5"/></svg>'
const CHUTE_SVG = '<svg class="hud-ic ic-chute" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5a7 7 0 0 1 14 0H3z"/><path d="M4.5 10.5L10 16.5l5.5-6"/><path d="M10 10.5v6"/></svg>'
const FLY_SVG = '<svg class="hud-ic ic-fly" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 13c2.5-5 6-7.5 15-8-1.8 4.2-4.8 7-9.2 7.5"/><path d="M7.5 12.5L5 16.5"/></svg>'
const WALK_SVG = '<svg class="hud-ic ic-walk" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.5" cy="4.2" r="1.6"/><path d="M10 6.5l-1 4.5-2.8 5"/><path d="M9.5 10l2.8 2 1.2 4"/><path d="M7 9l3.2-1.5 2.8 1.5"/></svg>'
const DOWN_SVG = '<svg class="hud-ic" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 5v10"/><path d="M5.5 10.5L10 15l4.5-4.5"/></svg>'
const SHOOT_SVG = '<svg class="hud-ic ic-shoot" viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4.5c2.2 0 4.5 2.3 4.5 4.5l-6.8 6.8-4.5-4.5z" fill="currentColor" fill-opacity="0.22"/><path d="M14.5 4.5c2.2 0 4.5 2.3 4.5 4.5l-6.8 6.8-4.5-4.5z"/><path d="M6.2 12.8l4.5 4.5-2.2 2.2-4.5-4.5z" fill="currentColor"/><path d="M17.5 3.5l3-1M20 7.5l2.5-.5M16 1l.5-0.5" opacity="0.72"/></svg>'
const RELOAD_SVG = '<svg class="hud-ic ic-reload" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.5 7.5A6 6 0 1 0 16 12"/><path d="M16 4v3.8h-3.8"/><path d="M10 7.5v5" stroke-width="2.1"/></svg>'
const AIM_SVG = '<svg class="hud-ic ic-aim" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="5.5"/><path d="M10 2v3M10 15v3M2 10h3M15 10h3"/><circle cx="10" cy="10" r="1.2" fill="currentColor" stroke="none"/></svg>'
const GEAR_SVG = '<svg class="hud-ic ic-gear" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M12 2.8l1.6 2.4 2.8-.8.6 2.9 2.8.9-.9 2.8 2.3 1.9-2.3 1.9.9 2.8-2.8.9-.6 2.9-2.8-.8L12 21.2l-1.6-2.4-2.8.8-.6-2.9-2.8-.9.9-2.8L2.8 12l2.3-1.9-.9-2.8 2.8-.9.6-2.9 2.8.8z"/></svg>'
const DRIVE_ICONS: Record<string, string> = {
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
const toolSvg = (toolName: string) => {
  const path = TOOL_ICONS[toolName]
  return path
    ? `<svg class="tool-ic" viewBox="0 0 64 32" aria-hidden="true">${path}</svg>`
    : `<span class="tool-glyph" aria-hidden="true">${toolName.slice(0, 1).toUpperCase()}</span>`
}

const STYLE = /* css */ `
/* ── The HUD scales with the screen's height (#1184) ──
   Laid out in CSS px for a 730 px tall window; taller windows (1080p, 4K, a TV) grow the whole desktop HUD together, so
   the gaps between panels scale with them. --hud-scale is a number hud-shell.ts updateHudScale() writes on the root
   (the height over 730, kept to 1300 px of layout across, times the UI scale). Only the top-level HUD roots take the
   zoom (a zoom on a child would compound). Phones keep their own layouts. Script that writes a screen position into a
   zoomed root divides by hudZoom(). Inside a zoomed root vh and vw are zoomed too: a rule there that needs the real
   viewport writes calc(100dvh / var(--hud-scale)), and a box that fills the screen is sized by its fixed inset. */
@media (pointer: fine) {
  :is(#minimap, #realm, #over, #where, #lobby-tag) { zoom: var(--hud-scale, 1); }
  /* The 16:9 frame (Settings, off by default): on a wider screen the corner pieces come in to the edges of a 16:9 band.
     --hud-inset is 0 otherwise (hud-shell.ts). A margin on each piece, never on a root: marks on the world and the
     crosshair are placed in screen coordinates and must not move. A new piece anchored to a side joins its list. */
  html :is(#minimap, #where, #lobby-tag, #card, #realm .lobbies, .police-hud .ph-health, [data-panel="wand-take"], [data-panel="store-checklist"], .vw-enter-hint) { margin-left: var(--hud-inset, 0px); }
  html :is(#realm .fold, #realm .held, #realm [data-panel="ammo-vitals"], .police-hud .ph-wanted, [data-panel="drive-hud"], [data-panel="phone"], [data-panel="phone-trigger"], [data-panel="phone-toast"], [data-panel="radio-trigger"], [data-panel="radio-toast"], [data-panel="radio-yt"], [data-panel="offers"]) { margin-right: var(--hud-inset, 0px); }
}
/* ── Voxelmorphism 2.0 "slim" look: anodized gunmetal alloy, Carbon PBT, warm terracotta & mint-cyan Tide glow (#812) ── */
html[data-hud] :is(#realm, #over, #lobby-tag, #first) {
  --vx-look: slim;
  --vx-ink: var(--vx-hw-ink, #e8eef2);
  --vx-ink-quiet: var(--vx-hw-ink-dim, #9eb0bc);
  --lit-legend: var(--vx-hw-cap-ink, #eef2f5);
  --vx-on-enamel: #fff6f0;
  --vx-danger-text: #ff7e70;
  --vx-danger-legend: #ff8e80;
  --vx-key: #2c3136;
  --vx-chalk: #212c34;
  --vx-chalk-top: #3a4a54;
  --vx-chalk-side: #13181d;
  --vx-slate: #1b242b;
  --vx-floor: #101519;
  --vx-steel: #52636e;
  --vx-enamel: #c46539;
  --vx-enamel-top: #d47245;
  --vx-enamel-side: #7a391c;
  --vx-led: var(--vx-hw-cyan, #6ef7e6);
  --hud-font: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
}

/* Fine 2px voxel pitch for sleek low-profile in-play keys; 3px for the Settings enclosure. */
html[data-hud] #realm .fold,
html:not(.first)[data-hud] #realm :is(.lobbies, .held, .toolkey, .act .vx-button, .cue, .float, .float .cap),
html[data-hud] #first .corner .vx-button,
html:not(.first)[data-hud] #lobby-tag,
html:not(.first)[data-hud] #ask-row .ask-voxel,
html:not(.first)[data-hud] [data-panel="living"] .vx-button,
html:not(.first)[data-hud] [data-panel="wand-take"] .vx-button,
html:not(.first)[data-hud] [data-panel="phone-trigger"] .vx-button,
html:not(.first)[data-hud] [data-panel="radio-trigger"] .vx-button {
  --vx: 2px;
}
html[data-hud] #realm .sky {
  --vx: 3px;
  border-top: 0;
  --vx-key-size: 13px;
}

/* The first view's corner (Credits, and the lockers' count beside it): slim keys of the HUD's size. */
html[data-hud] #first .corner .vx-button { display: inline-flex; align-items: center; gap: 6px; block-size: 36px; min-block-size: 36px; padding: 0 13px; opacity: 1; }
html[data-hud] #first .corner { gap: 10px; }
@media (pointer: coarse) { html[data-hud] #first .corner .vx-button { block-size: 44px; min-block-size: 44px; } }

/* In play, Credits moves into the Settings panel's keys and Mapillary attribution sits cleanly inside #minimap. */
html:not(.first)[data-hud] #first .corner { display: none !important; }
/* While the Settings panel or radial pie wheel is open, hide overlapping corner chrome cleanly. */
html:not(.first)[data-hud]:has(#realm.open) :is(#ask:not(.open), #realm .held),
html:not(.first)[data-hud].choosing #ask:not(.open) { visibility: hidden !important; }

#realm[data-hud] .help, #realm[data-hud] .stick { display: none !important; }
/* ── Driving on a desk, the top corners are clear (#1332) ──
   At rest only the minimap and the tachometer show. The card of the car's name and keys, the servers key and a lobby's
   tag go from the top left; the Settings gear and the phone's key from the top right (Esc, the phone's own key and the
   pad's buttons still open them). Health shows only on a hit or below half, tucked under the minimap, and the stars only
   while wanted, in the top right corner (police-ui.ts). By touch these keys stay (#1333). */
@media (pointer: fine) {
  html[data-hud].driving #card,
  html[data-hud].driving #lobby-tag,
  html[data-hud].driving #realm .lobbies,
  html[data-hud].driving #realm:not(.open) > .fold,
  html[data-hud].driving [data-panel="phone-trigger"] { display: none !important; }
  /* Health is a razor-slim strip tucked under the minimap, its width (#1378): the minimap (and the street's name over
     it) stands up by the strip's height while it shows (a hit in the last 10 s, or below half), and back down when it goes. */
  html[data-hud].driving .police-hud .ph-health { top: auto !important; left: max(18px, env(safe-area-inset-left)); bottom: max(18px, env(safe-area-inset-bottom)); width: var(--mm-w); height: 12px; gap: 4px; padding: 2px 3px 2px 4px; }
  html[data-hud].driving .police-hud .ph-health-track { gap: 2px; padding: 1.5px; }
  html[data-hud].driving .police-hud :is(.ph-health-ic, .ph-health-ic svg) { width: 8px; height: 8px; }
  /* (The street's name stands above the minimap and goes up with it. The lift is instant: sliding, the minimap would
     pass over the strip that has just appeared, test/police-hud.mjs.) */
  html[data-hud].driving:has(.police-hud:not([hidden]) .ph-health:not([hidden])) :is(#minimap, #where) { translate: 0 -16px; }
  /* The driving HUD's other housings (minimap frame, health strip, wanted pod) take the tint of a chosen Finish &
     Fittings enclosure (#1351, hud-shell.ts applyHudEnclosure) as the tachometer's bezel does; their inks stay. */
  html[data-hud][data-vx-enclosure].driving :is(#minimap, .police-hud) { --vx-hw-glass: var(--dh-enc-glass); --vx-hw-bezel: var(--dh-enc-bezel); --vx-hw-rim-hi: var(--dh-enc-rim); --vx-hw-rule: var(--dh-enc-rule); }
  html[data-vx-enclosure="graphite-walnut"] { --dh-enc-glass: rgb(18 18 20 / 0.76); --dh-enc-bezel: linear-gradient(180deg, #2e2f33 0%, #18181b 8%, #121214 92%, #0b0b0c 100%); --dh-enc-rim: rgb(197 166 109 / 0.32); --dh-enc-rule: rgb(197 166 109 / 0.16); --dh-enc-solid: rgb(18 18 20); --dh-enc-trim: linear-gradient(135deg, #c9b27c, #5a4b2c); }
  html[data-vx-enclosure="smoke-poly"] { --dh-enc-glass: rgb(16 24 34 / 0.6); --dh-enc-bezel: linear-gradient(160deg, rgb(73 88 101 / 0.62), rgb(20 29 41 / 0.66) 40%, rgb(8 14 22 / 0.76)); --dh-enc-rim: rgb(174 204 223 / 0.36); --dh-enc-rule: rgb(174 204 223 / 0.16); --dh-enc-solid: rgb(16 24 34); --dh-enc-trim: linear-gradient(135deg, #eef3f6, #7d8a93); }
  html[data-vx-enclosure="walnut-bronze"] { --dh-enc-glass: rgb(43 32 24 / 0.8); --dh-enc-bezel: linear-gradient(180deg, #6d4a30 0%, #4f3423 8%, #3a271a 92%, #24170e 100%); --dh-enc-rim: rgb(197 166 109 / 0.5); --dh-enc-rule: rgb(197 166 109 / 0.2); --dh-enc-solid: rgb(43 32 24); --dh-enc-trim: linear-gradient(135deg, #e0c27a, #8a6a2e); }
  html[data-vx-enclosure="forged-carbon"] { --dh-enc-glass: rgb(24 26 29 / 0.8); --dh-enc-bezel: linear-gradient(180deg, #3a3e42 0%, #1e2023 8%, #181a1d 92%, #0e0f11 100%); --dh-enc-rim: rgb(186 193 197 / 0.4); --dh-enc-rule: rgb(186 193 197 / 0.16); --dh-enc-solid: rgb(24 26 29); --dh-enc-trim: linear-gradient(135deg, #c3cbd0, #5c656b); }
  html[data-vx-enclosure="glazed-ceramic"] { --dh-enc-glass: rgb(30 29 26 / 0.74); --dh-enc-bezel: linear-gradient(180deg, #fffff5 0%, #ece9df 8%, #dfdbce 92%, #b8b3a6 100%); --dh-enc-rim: rgb(255 255 245 / 0.7); --dh-enc-rule: rgb(255 255 245 / 0.2); --dh-enc-solid: rgb(30 29 26); --dh-enc-trim: linear-gradient(135deg, #ffffff, #9aa3a9); }
  html[data-vx-enclosure="jade-poly"] { --dh-enc-glass: rgb(6 40 37 / 0.66); --dh-enc-bezel: linear-gradient(160deg, rgb(50 138 131 / 0.7), rgb(6 44 41 / 0.7) 40%, rgb(4 26 24 / 0.8)); --dh-enc-rim: rgb(120 210 196 / 0.42); --dh-enc-rule: rgb(207 144 83 / 0.22); --dh-enc-solid: rgb(6 40 37); --dh-enc-trim: linear-gradient(135deg, #e3c27c, #8a6a2e); }
  html[data-vx-enclosure="purple-poly"] { --dh-enc-glass: rgb(34 20 54 / 0.66); --dh-enc-bezel: linear-gradient(160deg, rgb(130 98 161 / 0.7), rgb(39 23 62 / 0.7) 40%, rgb(22 12 36 / 0.8)); --dh-enc-rim: rgb(196 170 226 / 0.42); --dh-enc-rule: rgb(206 198 186 / 0.2); --dh-enc-solid: rgb(34 20 54); --dh-enc-trim: linear-gradient(135deg, #e3c27c, #8a6a2e); }
  /* (Reduced transparency, by the OS or the Comfort switch, keeps every housing opaque, kit SPEC: the enclosure's glass
     without its alpha.) */
  html[data-hud][data-vx-solid="1"][data-vx-enclosure].driving :is(#minimap, .police-hud) { --vx-hw-glass: var(--dh-enc-solid); --vx-hw-bezel: var(--dh-enc-solid); }
  @media (prefers-reduced-transparency: reduce) { html[data-hud][data-vx-enclosure].driving :is(#minimap, .police-hud) { --vx-hw-glass: var(--dh-enc-solid); --vx-hw-bezel: var(--dh-enc-solid); } }
  html[data-hud].riding.driving:not(.in-interior):not(.first) .police-hud .ph-wanted { top: var(--vx-hud-edge-top, 9px); right: var(--vx-hud-edge-right, 9px); }
}
/* ── On foot on a desk, the top corners are razor-slim strips of one height (#1376) ──
   Health (top left, only for 10 s after a hit or below half, police-ui.ts) and the weapon strip (top right, the pod:
   "<mag> / ∞ · NAME" and its silhouette on one line) are both --hud-strip-h tall; the wanted pod is that height too and
   tucks directly under the weapon strip, or into the corner with none. Every housing (minimap, strips, wanted pod, the
   district toast, minimap.ts) wears the chosen Finish & Fittings enclosure on foot as it does driving, its standoffs
   and screws the enclosure's metal (brass on Atomic Jade and Purple); their readouts keep their inks. */
@media (pointer: fine) {
  html[data-hud]:not(.driving) .police-hud .ph-health { height: var(--hud-strip-h); padding: 6px 8px 6px 9px; }
  html[data-hud]:not(.driving) .police-hud .ph-wanted { height: var(--hud-strip-h); padding: 0 6px; }
  html[data-hud]:not(.driving) .police-hud .ph-stars { padding: 2px 6px; }
  html[data-hud]:not(.driving) .police-hud .ph-star { width: 16px; height: 16px; }
  html[data-hud="wheel"]:not(.driving):not(.holstered):not(.in-interior):not(.first) .police-hud .ph-wanted { top: calc(var(--wp-top, var(--vx-hud-edge-top, 9px)) + var(--hud-strip-h) + 6px); }
  html[data-hud][data-vx-enclosure] :is(#minimap, .police-hud, #realm .held, #hood-toast) { --vx-hw-glass: var(--dh-enc-glass); --vx-hw-bezel: var(--dh-enc-bezel); --vx-hw-rim-hi: var(--dh-enc-rim); --vx-hw-rule: var(--dh-enc-rule); --vx-hw-trim: var(--dh-enc-trim); --vx-hw-screw: var(--dh-enc-trim); }
  html[data-hud][data-vx-solid="1"][data-vx-enclosure] :is(#minimap, .police-hud, #realm .held, #hood-toast) { --vx-hw-glass: var(--dh-enc-solid); --vx-hw-bezel: var(--dh-enc-solid); }
  @media (prefers-reduced-transparency: reduce) { html[data-hud][data-vx-enclosure] :is(#minimap, .police-hud, #realm .held, #hood-toast) { --vx-hw-glass: var(--dh-enc-solid); --vx-hw-bezel: var(--dh-enc-solid); } }
}
/* While the wheel is held open (#1376) the corner pods step back, dimmed and softly blurred, so the octagon holds the eye.
   (Dimmed by filter, never by opacity: a filter's opacity multiplies the piece's own, so whatever is hidden, as the
   district toast between arrivals, stays hidden; setting opacity here would bring it up at half.) */
html[data-hud].choosing :is(#minimap, #where, .police-hud .ph-health, .police-hud .ph-wanted, #realm .held, #hood-toast) { filter: blur(1.5px) saturate(0.85) opacity(0.5); pointer-events: none; }
@media (prefers-reduced-transparency: reduce) { html[data-hud].choosing :is(#minimap, #where, .police-hud .ph-health, .police-hud .ph-wanted, #realm .held, #hood-toast) { filter: opacity(0.4); } }
html[data-hud][data-vx-solid="1"].choosing :is(#minimap, #where, .police-hud .ph-health, .police-hud .ph-wanted, #realm .held, #hood-toast) { filter: opacity(0.4); }
/* A thing's cue in the world ("E Take the van", hud.ts) is not drawn over the open Settings drawer or radial wheel. */
html[data-hud]:is(.drawer, .choosing) #over > #cues { visibility: hidden; }
/* The street's name steps aside while the line to say something on is open (on a phone on its side they share the top). */
html[data-hud]:has(#realm .egg-line:not([hidden])) :is(#where, #realm .held) { visibility: hidden; }

/* ── Shared crisp typography & surface polish for slim voxel buttons ── */
html[data-hud] #realm .fold,
html:not(.first)[data-hud] #realm :is(.lobbies, .held, .toolkey, .act .vx-button),
html[data-hud] #first .corner .vx-button,
html:not(.first)[data-hud] #lobby-tag,
html:not(.first)[data-hud] [data-panel="living"] .vx-button,
html:not(.first)[data-hud] [data-panel="wand-take"] .vx-button {
  font: 600 12.5px/1 var(--hud-font);
  letter-spacing: 0.015em;
  color: var(--lit-legend);
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
  transition: opacity 0.25s ease-out;
}
html:not(.first)[data-hud] #realm .act :is(.use, .shoot, .drive),
html:not(.first)[data-hud] #realm .act .up.chute {
  color: #ffffff;
}

/* Settings gear button (first view and play): whisper-slim voxel key top-right (32px desktop, 44px touch). */
html[data-hud] #realm .fold {
  position: absolute;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  top: var(--vx-hud-edge-top, max(14px, env(safe-area-inset-top)));
  right: var(--vx-hud-edge-right, max(14px, env(safe-area-inset-right)));
  inline-size: 32px;
  block-size: 32px;
  min-inline-size: 32px;
  min-block-size: 32px;
  padding: 0;
  opacity: 0.78;
}
@media (hover: hover) and (pointer: fine) {
  html[data-hud] #realm .fold:hover { opacity: 1; }
}

/* Servers / active lobby badge in play: slim voxel key at top-left. */
html:not(.first)[data-hud] #realm .lobbies,
html:not(.first)[data-hud] #lobby-tag {
  top: max(18px, env(safe-area-inset-top));
  left: max(18px, env(safe-area-inset-left));
  display: inline-flex;
  align-items: center;
  gap: 8px;
  block-size: 38px;
  min-block-size: 38px;
  padding: 0 14px;
}
html:not(.first)[data-hud]:has(#realm .lobbies, #lobby-tag) #card { top: calc(max(18px, env(safe-area-inset-top)) + 50px); }

/* ── Contextual cues: slim 2-course smoked voxel card with miniature voxel keycap ── */
#realm .cues { position: absolute; left: 0; top: 0; display: grid; gap: 6px; pointer-events: none !important; }
html:has(#choice:not([hidden]), #ask.open, #connect[open], #radio-picker[open], #ai-line:not([hidden])) #realm .cues { visibility: hidden; }
#realm .cue {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  padding: 6px 12px 6px 10px;
  border-top: 0;
  color: var(--vx-ink);
  font: 500 12.5px/1.2 var(--hud-font);
  white-space: nowrap;
  opacity: 0;
  translate: -4px 0;
  transition: opacity 0.25s ease-out, translate 0.3s cubic-bezier(0.23, 1, 0.32, 1);
}
#realm .cue.on { opacity: 1; translate: 0 0; }
#realm .cue:not(.on) { position: absolute; }
#realm .cue .vx-kbd {
  --vx: 2px;
  min-inline-size: 20px;
  min-block-size: 20px;
  padding: 0 6px;
  font: 600 11px/1 var(--vx-mono);
  color: #f4f7fc;
}

/* ── Floating hollow stepped octagonal voxel thumbstick gimbal + sculpted concave voxel cap ──
   The interior MUST stay strictly open/transparent even under prefers-reduced-transparency so the street stays clear. */
#realm .float {
  position: absolute;
  left: 0;
  top: 0;
  inline-size: 96px;
  block-size: 96px;
  margin: -48px 0 0 -48px;
  background: transparent !important;
  border: 0 !important;
  box-shadow: none !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
  pointer-events: none !important;
  opacity: 0;
  transition: opacity 0.12s ease-out;
}
#realm .float.on { opacity: 1; }
#realm .float .gimbal-ring {
  position: absolute;
  inset: 0;
  inline-size: 100%;
  block-size: 100%;
  pointer-events: none;
  overflow: visible;
}
#realm .float[data-vx-live] .gimbal-ring { display: none; }
#realm .float .gimbal-ring .gr-outer { fill: none !important; stroke: rgb(26 34 40 / 0.72); stroke-width: 7; stroke-linejoin: miter; }
#realm .float .gimbal-ring .gr-bevel { fill: none !important; stroke: rgb(206 226 238 / 0.42); stroke-width: 1.5; stroke-linejoin: miter; }
#realm .float .gimbal-ring .gr-pip { fill: var(--vx-hw-cyan, #6ef7e6); opacity: 0.9; }
@media (prefers-reduced-transparency: reduce) {
  #realm .float .gimbal-ring .gr-outer { stroke: #1a2228; }
  #realm .float .gimbal-ring .gr-bevel { stroke: #c6dae6; }
}
html[data-vx-solid="1"] #realm .float .gimbal-ring .gr-outer { stroke: #1a2228; }
html[data-vx-solid="1"] #realm .float .gimbal-ring .gr-bevel { stroke: #c6dae6; }
#realm .float .cap {
  position: absolute;
  left: 50%;
  top: 50%;
  inline-size: 36px;
  block-size: 36px;
  margin: -18px 0 0 -18px;
  min-inline-size: 0;
  min-block-size: 0;
  padding: 0;
  border-radius: 50%;
  pointer-events: none;
}
#realm .float .cap:not([data-vx-live]) {
  background: radial-gradient(circle at 38% 32%, #48525b, #23282e 68%, #14181c);
  border: 1.5px solid rgb(210 228 240 / 0.36);
  box-shadow: 0 3px 8px rgb(0 0 0 / 0.56), inset 0 1px 0 rgb(255 255 255 / 0.24);
}

/* ── Held tool slim voxel key (desktop bottom-right) & pie wheel ── */
#realm .held { display: none; }
#realm .wheel { z-index: 3; pointer-events: none !important; }
#realm .tool-ic { inline-size: 24px; block-size: 12px; fill: currentColor; flex: none; opacity: 0.94; }
#realm .tool-glyph { display: inline-grid; place-items: center; inline-size: 18px; block-size: 18px; border-radius: 3px; border: 1.5px solid currentColor; font-size: 10px; flex: none; }

@media (prefers-reduced-motion: reduce) {
  #realm .cue, #realm .float, #realm[data-hud] :is(.tools, .act, .act *, .held, .fold) { transition: none !important; }
  #realm .cue { translate: none; }
}

/* ── wheel ── */
#realm[data-hud="wheel"] .tools { display: none; }
/* The weapon pod (#1329, #1376): a razor-slim machined smoked-glass strip top right, as tall as the health strip
   (--hud-strip-h): "<mag> / ∞ · NAME" on one line and the tool's voxel silhouette after it. No key badge (the wheel's
   key is said in its title and to a reader) and no accuracy word (the crosshair shows spread). Gone while holstered, so
   a peaceful walk shows only the minimap. It stands left of the Settings gear while the gear shows, and in the corner
   while play holds the pointer. */
html[data-hud] { --wp-right: calc(var(--vx-hud-edge-right, 9px) + 38px); --wp-top: var(--vx-hud-edge-top, 9px); --hud-strip-h: 28px; }
html:is([data-hud="quiet"], [data-hud="wheel"]).away { --wp-right: var(--vx-hud-edge-right, 9px); }
html:not(.away):has([data-panel="phone-trigger"].has-unread) { --wp-top: calc(var(--vx-hud-edge-top, 9px) + 44px); }
html:not(.first)[data-hud="wheel"] #realm .held {
  position: absolute;
  top: var(--wp-top);
  right: var(--wp-right);
  display: inline-grid;
  grid-auto-flow: column;
  align-items: center;
  gap: 10px;
  box-sizing: border-box;
  block-size: var(--hud-strip-h, 28px);
  min-block-size: 0;
  min-inline-size: 0;
  padding: 0 10px 0 12px;
  border: 0;
  margin: 0;
  cursor: pointer;
  font: 700 9.5px/1.1 var(--hud-font);
  letter-spacing: 0.07em;
  text-transform: uppercase;
  text-align: left;
  color: var(--vx-hw-ink, #e2ebf0);
  text-shadow: none;
  pointer-events: auto;
}
html:not(.first)[data-hud="wheel"].holstered #realm .held { display: none !important; }
#realm .held .wp-read { display: flex; align-items: baseline; gap: 7px; min-inline-size: 0; white-space: nowrap; }
#realm .held .wp-ammo { display: flex; align-items: baseline; gap: 4px; font-variant-numeric: tabular-nums; }
#realm .held.ammo .name::before { content: '·'; margin-inline-end: 7px; color: var(--vx-hw-ink-dim, rgb(212 226 236 / 0.64)); }
#realm .held:not(.ammo) .wp-ammo { display: none; }
#realm .held .wp-mag { font: 700 17px/1 var(--vx-mono, ui-monospace, monospace); letter-spacing: 0; color: #f6f8fa; }
#realm .held .wp-res { font: 600 12px/1 var(--vx-mono, ui-monospace, monospace); letter-spacing: 0; color: var(--vx-hw-ink-dim, rgb(212 226 236 / 0.64)); }
#realm .held.low .wp-mag { color: var(--vx-hw-accent-ink, #ff6a2e); text-shadow: 0 0 8px rgb(255 79 36 / 0.45); }
#realm .held.reloading .wp-mag { opacity: 0.5; }
#realm .held .name { max-inline-size: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--vx-hw-ink, #e2ebf0); }
#realm .held .ic { display: grid; place-items: center; }
#realm .held .ic .tool-ic { inline-size: 44px; block-size: 22px; fill: #eef2f5; opacity: 0.92; }
#realm .held .ic .tool-glyph { inline-size: 18px; block-size: 18px; }
#realm .held .vx-bolt.tl { top: 3px; left: 3px; }
#realm .held .vx-bolt.tr { top: 3px; right: 3px; }
#realm .held .vx-bolt.bl { bottom: 3px; left: 3px; }
#realm .held .vx-bolt.br { bottom: 3px; right: 3px; }
#realm .held:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
/* On a desk the pod carries the magazine: the shooter's separate read-out is for touch and the other HUD styles. */
@media (pointer: fine) { html[data-hud="wheel"] #realm [data-panel="ammo-vitals"] { display: none !important; } }
#realm .toolkey { touch-action: none; }
html.in-interior #realm :is(.held, .tools) { display: none !important; }
html.in-interior #where { display: none !important; }
html[data-hud] #realm .time-stop-pill {
  position: absolute;
  left: 50%;
  top: max(18px, calc(env(safe-area-inset-top, 0px) + 14px));
  transform: translateX(-50%);
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-radius: 3px;
  border: 1.5px solid rgba(160, 200, 255, 0.52);
  background: rgba(16, 24, 38, 0.84);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  color: #e6f0ff;
  font: 700 11.5px/1.1 var(--hud-font);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  pointer-events: auto;
  cursor: pointer;
  touch-action: manipulation;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.42);
  white-space: nowrap;
  transition: transform 0.1s ease-out, background 0.14s ease-out;
}
html[data-hud] #realm .time-stop-pill:active { transform: translateX(-50%) scale(0.97); }
html[data-hud] #realm .time-stop-pill[hidden] { display: none; }
@media (pointer: coarse) and (orientation: portrait) {
  html[data-hud] #realm .time-stop-pill { top: calc(env(safe-area-inset-top, 0px) + 130px); }
}

/* ── Shooter ammo & weapon vitals readout (slim hardware bezel, shown only in 'shooter' HUD mode) ── */
#realm [data-panel="ammo-vitals"] {
  position: absolute;
  right: max(14px, env(safe-area-inset-right));
  bottom: calc(max(14px, env(safe-area-inset-bottom)) + 88px);
  display: none;
  flex-direction: column;
  gap: 3px;
  min-inline-size: 112px;
  padding: 5px 9px 6px;
  border-radius: 5px;
  background: var(--vx-hw-bezel, linear-gradient(180deg, #52636e 0%, #3a4a54 7%, #2e3b44 93%, #1e272e 100%));
  border: 1px solid var(--vx-hw-rim-hi, rgb(196 222 236 / 0.28));
  color: var(--vx-hw-ink, #e2ebf0);
  pointer-events: none;
  font-variant-numeric: tabular-nums;
  box-shadow: 0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.28)) inset, 0 -1px 0 var(--vx-hw-rim-lo, rgb(7 11 14 / 0.86)) inset, 0 8px 20px rgba(0, 0, 0, 0.44);
}
html.shooter-hud:not(.riding):not(.drawer):not(.choosing):not(.first):not(.map-open):not(.phone-open):not(.in-interior):not(.workbench):not(:has(#ask.open)):not(:has(#realm .egg-line:not([hidden]))) #realm [data-panel="ammo-vitals"] {
  display: flex;
}
html.shooter-hud [data-panel="radio-toast"] {
  bottom: calc(max(14px, env(safe-area-inset-bottom)) + 156px);
}
#realm [data-panel="ammo-vitals"] .av-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font: 700 9.5px/1.1 var(--hud-font);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim, rgba(212, 226, 236, 0.78));
}
#realm [data-panel="ammo-vitals"] .av-name {
  max-inline-size: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--vx-hw-cyan, #6ef7e6);
}
#realm [data-panel="ammo-vitals"] .av-badge {
  padding: 1px 4px;
  border-radius: 2px;
  background: rgba(110, 247, 230, 0.14);
  border: 1px solid rgba(110, 247, 230, 0.36);
  color: var(--vx-hw-cyan, #6ef7e6);
  font: 700 8.5px/1.1 var(--vx-mono, ui-monospace, monospace);
}
#realm [data-panel="ammo-vitals"] .av-badge[hidden] { display: none; }
#realm [data-panel="ammo-vitals"] .av-well {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  padding: 3px 7px;
  border-radius: 4px;
  background: #0a0e12;
  box-shadow: 0 1.5px 4px rgb(0 0 0 / 0.88) inset, 0 0 0 1px rgb(255 255 255 / 0.06);
}
#realm [data-panel="ammo-vitals"] .av-mag {
  font: 700 20px/1 var(--vx-mono, ui-monospace, monospace);
  color: var(--vx-hw-amber, #ffbe66);
  text-shadow: 0 0 8px var(--vx-hw-amber-glow, rgb(255 179 71 / 0.45));
}
#realm [data-panel="ammo-vitals"].low .av-mag {
  color: #ff6e62;
  text-shadow: 0 0 8px rgb(255 90 74 / 0.52);
}
#realm [data-panel="ammo-vitals"] .av-res {
  font: 600 11px/1 var(--vx-mono, ui-monospace, monospace);
  color: rgba(220, 232, 240, 0.68);
}
#realm [data-panel="ammo-vitals"] .av-state {
  font: 700 9px/1 var(--vx-mono, ui-monospace, monospace);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: rgba(212, 226, 236, 0.72);
}
#realm [data-panel="ammo-vitals"].reloading .av-state {
  color: var(--vx-hw-amber, #ffbe66);
}
@media (pointer: coarse) {
  #realm [data-panel="ammo-vitals"] {
    bottom: auto;
    right: max(14px, calc(env(safe-area-inset-right, 0px) + 14px));
    top: calc(env(safe-area-inset-top, 0px) + 66px);
    min-inline-size: 98px;
    padding: 4px 7px 5px;
  }
  #realm [data-panel="ammo-vitals"] .av-mag { font-size: 16px; }
  @media (orientation: landscape) {
    #realm [data-panel="ammo-vitals"] {
      right: auto;
      left: calc(max(14px, env(safe-area-inset-left, 0px) + 14px) + 146px);
      top: calc(env(safe-area-inset-top, 0px) + 12px);
    }
  }
}
@media (prefers-reduced-transparency: reduce) {
  #realm [data-panel="ammo-vitals"] { background: #1e272e; }
}
html[data-vx-solid="1"] #realm [data-panel="ammo-vitals"] { background: #1e272e; }

/* ── context & quiet ── */
#realm[data-hud="context"] .tools { left: auto; right: max(16px, env(safe-area-inset-right)); bottom: auto; top: 50%; transform: translateY(-50%); }
#realm[data-hud="quiet"] .tools { left: auto; right: max(16px, env(safe-area-inset-right)); bottom: auto; top: 50%; transform: translateY(-50%); transition: opacity 0.3s ease-out; }
html[data-hud].hung #aim, html[data-hud].aim-body #aim, html.choosing #aim, html.drawer #aim, html:has(#ask.open) #aim { visibility: hidden; }
#realm[data-hud="quiet"]:not(.flash) .tools { opacity: 0; pointer-events: none; }
/* On a desk the bank stands between Settings and Make, its words in the HUD's face on the Settings panel's 3 px voxels
   (#255: in the key font's small size they were 8 px tall and thin, and on 4 px voxels the thirteen keys ran under Make). */
@media (pointer: fine) {
  #realm:is([data-hud="context"], [data-hud="quiet"]) .tools { --vx: 3px; }
  #realm:is([data-hud="context"], [data-hud="quiet"]) .tools > label { font: 600 14px/1 var(--hud-font); letter-spacing: 0.01em; }
}
@media (pointer: fine) { html[data-hud="quiet"]:not(.away) #realm[data-hud="quiet"] .tools { opacity: 1; pointer-events: auto; } }

/* Active play fade (pointer locked on desktop): fade secondary chrome so San Francisco fills the screen. */
html:is([data-hud="quiet"], [data-hud="wheel"]).away :is(#realm .fold, #realm .sky, #hud) { opacity: 0 !important; pointer-events: none !important; transition: opacity 0.35s ease-out; }
/* (The car key, by touch beside ✦, rests and wakes with it: put away in quiet, dimmed with the wheel, #255. Its own
   selectors, not inside an :is() with #ask, whose weight would beat the rule that puts it away while riding or choosing.) */
html:is([data-hud="quiet"], [data-hud="wheel"]).away #ask:not(.open),
html:is([data-hud="quiet"], [data-hud="wheel"]).away [data-panel="summon"] .vx-button { opacity: 0 !important; pointer-events: none !important; }
/* (The wand's key, context and quiet only, goes with them in quiet: it stayed whole while all else rested, #255.) */
html[data-hud="quiet"].away [data-panel="wand-take"],
html[data-hud="quiet"].away [data-panel="wand-take"] .vx-button { opacity: 0 !important; pointer-events: none !important; }
html:is([data-hud="quiet"], [data-hud="wheel"]).away:not(.arrived) #where { opacity: 0 !important; transition: opacity 0.4s ease-out; }
html[data-hud="quiet"] :is(#where, #realm .fold) { transition: opacity 0.25s ease-out; }

/* ── Collapsed Ask trigger: real slim voxel keycap behind ✦ Make ↵ (desktop) and ✦ (mobile) ── */
html:not(.first)[data-hud] #ask:not(.open) #ask-row {
  position: relative;
  background: transparent;
  border-color: transparent;
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html:not(.first)[data-hud] #ask:not(.open) #ask-row > :not(.ask-voxel) { position: relative; z-index: 1; }
html:not(.first)[data-hud] #ask:not(.open) #ask-row .ask-voxel {
  display: block;
  position: absolute;
  inset: 0;
  min-inline-size: 0;
  min-block-size: 0;
  padding: 0;
  pointer-events: none;
  z-index: 0;
}
html:not(.first)[data-hud] #ask.open #ask-row .ask-voxel { display: none; }

@media (pointer: fine) {
  html:not(.first)[data-hud] #ask:not(.open) {
    left: auto;
    right: max(14px, env(safe-area-inset-right));
    bottom: calc(max(14px, env(safe-area-inset-bottom)) + 39px);
    transform: none;
    width: auto;
    opacity: 0.76;
  }
  @media (hover: hover) {
    html:not(.first)[data-hud] #ask:not(.open):hover { opacity: 1; }
  }
  html:not(.first)[data-hud] #ask:not(.open) #ask-row {
    gap: 3px;
    padding: 2px 6px 2px 7px;
    block-size: 28px;
    box-sizing: border-box;
  }
  html:not(.first)[data-hud] #ask:not(.open) #line {
    width: 36px;
    flex: none;
    padding: 0 1px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    cursor: pointer;
  }
  html:not(.first)[data-hud] #ask:not(.open) :is(#ask-picture, #ask-camera, #ask-which) { display: none; }
  html:not(.first) #where { bottom: calc(env(safe-area-inset-bottom, 0px) + 26px + var(--mm-h, 108px)) !important; left: max(16px, env(safe-area-inset-left)) !important; font-size: 11.5px !important; letter-spacing: 0.03em; }
  html[data-hud] [data-panel="wand-take"] { bottom: calc(env(safe-area-inset-bottom, 0px) + 52px + var(--mm-h, 108px) + var(--mm-head-h, 0px)); left: max(14px, env(safe-area-inset-left)); }
}

/* Street name: appears smoothly on arrival and fades out cleanly with crisp backdrop contrast. */
html[data-hud] #where { transition: opacity 0.55s ease-out; text-shadow: 0 1px 3px rgba(0, 0, 0, 0.88), 0 0 8px rgba(0, 0, 0, 0.6); }
html[data-hud] #where > div { box-sizing: border-box; max-inline-size: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
html[data-hud] #where > div:not(:empty) { display: inline-block; padding: 2px 8px; border-radius: 6px; background: rgba(12, 16, 24, 0.48); backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px); }
html[data-hud]:not(.arrived) #where { opacity: 0; }

/* The line to say something on (eggs.ts) at the top, in the middle. */
@media (pointer: fine) { html[data-hud] #realm .egg-line { bottom: auto !important; top: 20px !important; } }
/* On a desk the say card is one row, the ideas beside the field (#13: two rows, 150 px tall, it met the body under its
   canopy at 1280 x 720, whose box begins about 150 px down). Too narrow for one row, it wraps as before. */
@media (pointer: fine) and (min-width: 900px) {
  html[data-hud] #realm .egg-line { inline-size: min(1000px, calc(calc(100vw / var(--hud-scale, 1)) - 32px)) !important; }
  html[data-hud] #realm .egg-line .egg-ideas { flex: 0 1 auto !important; }
}

/* The wand's key (non-wheel modes) & wand bar. */
html:not(.first)[data-hud] [data-panel="wand-take"] button.vx-button { display: inline-flex; align-items: center; gap: 6px; block-size: 38px; min-block-size: 38px; padding: 0 12px; }
html[data-hud="wheel"] [data-panel="wand-take"] { display: none !important; }
html[data-hud] [data-panel="wand"] { bottom: auto; top: max(68px, calc(env(safe-area-inset-top) + 56px)); }
/* Summon Car button is touch-only (desktop uses G). */
[data-panel="summon"] { display: none; }

/* ── Mobile / Touch layout: clean top corners, hollow voxel thumbstick gimbal, compact slim voxel thumb cluster ── */
@media (pointer: coarse) {
  #realm[data-hud] .act { position: absolute; inset: 0; display: block; pointer-events: none !important; }
  #realm[data-hud] .act .fly { display: contents; }
  #realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .drive) { top: auto; }
  #realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive) {
    position: absolute;
    right: calc(env(safe-area-inset-right, 0px) + 14px + var(--x) - var(--w) / 2);
    bottom: calc(env(safe-area-inset-bottom, 0px) + 14px + var(--y) - var(--h) / 2);
    inline-size: var(--w);
    block-size: var(--h);
    min-inline-size: 0;
    min-block-size: 0;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    pointer-events: auto;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
    transition: opacity 0.28s ease-out, bottom 0.2s cubic-bezier(0.23, 1, 0.32, 1);
  }
  #realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive) .vx-label {
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
  }
  /* (By touch the kit no longer adopts these keys, so there is no .vx-label: the key itself stacks its picture over its
     word, as ref 50 has them.) */
  #realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive) { flex-direction: column; align-items: center; justify-content: center; gap: 2px; }
  #realm[data-hud] .act .hud-lbl { font: 600 9.5px/1 var(--hud-font); letter-spacing: 0.02em; opacity: 0.9; }
  /* The thumb arc (#1333, owner's ref 50): Shoot (Use, unarmed) where the thumb rests, the weapon key in the corner under
     it, Jump over the weapon, Aim over Shoot, Reload beside it, and the conditional get-in lens beside Reload. Each key
     has one place whatever else shows (#707: no key moves because another came), and no two boxes meet
     (test/mobile-hud-craft.mjs runs the recorder's overlap test over them). --x and --y are the key's middle from the
     corner, inside the safe area and the 14 px margin; upright and on its side alike. */
  #realm[data-hud] .act :is(.use, .shoot) { --w: 62px; --h: 62px; --x: 88px; --y: 62px; }
  #realm[data-hud] .act .toolkey { --w: 48px; --h: 48px; --x: 24px; --y: 24px; padding: 0; }
  #realm[data-hud] .act .up { --w: 48px; --h: 48px; --x: 24px; --y: 104px; }
  #realm[data-hud] .act .aim { --w: 48px; --h: 48px; --x: 82px; --y: 140px; }
  /* Clear the centre during a sustained fall. Keep the thumb controls available. */
  html.freefall #aim { visibility: hidden; }
  #realm[data-hud] .act .reload { --w: 48px; --h: 48px; --x: 150px; --y: 40px; }
  /* Get in (#1277, hud-enter.ts): the steering wheel, there only beside a vehicle that is looked at. */
  #realm[data-hud] .act .drive { --w: 56px; --h: 56px; --x: 152px; --y: 108px; flex-direction: column; gap: 2px; }
  #realm[data-hud] .act .down { --w: 46px; --h: 46px; --x: 24px; --y: 160px; }
  #realm[data-hud] .act .walks { --w: 46px; --h: 46px; --x: 24px; --y: 214px; }

  #realm[data-hud] .act .drive[hidden],
  #realm[data-hud] .act .down[hidden],
  #realm[data-hud] .act :is(.shoot, .reload, .aim)[hidden] { display: none; }
  html.shooter-hud #realm[data-hud] .act .use { display: none; }
  html:not(.shooter-hud) #realm[data-hud] .act :is(.shoot, .reload, .aim) { display: none; }
  /* Unarmed the arc is lean: no Aim, no Reload (and no weapon strip at the top). */
  html.holstered #realm[data-hud] .act :is(.aim, .reload) { display: none; }
  /* Make, Car and Fly are not thumb keys (#1333). A body already aloft keeps what brings it down: Down, and Walk
     (.walks while it says Walk, .flying). */
  #realm[data-hud] .act .walks:not(.flying) { display: none; }

  #realm[data-hud] .act .use .tool-ic { inline-size: 23px; block-size: 11.5px; }
  #realm[data-hud] .act .use .hud-lbl { font-size: 9px; opacity: 0.95; }
  /* Contextual icon swapping on mobile action keys. */
  #realm[data-hud] .act .up .ic-chute { display: none; }
  #realm[data-hud] .act .up.chute .ic-jump { display: none; }
  #realm[data-hud] .act .up.chute .ic-chute { display: block; }
  #realm[data-hud] .act .walks .ic-walk { display: none; }
  #realm[data-hud] .act .walks.flying .ic-fly { display: none; }
  #realm[data-hud] .act .walks.flying .ic-walk { display: block; }
  /* The weapon key: the tool's silhouette and a short name; hold and slide to choose (the wheel). */
  #realm[data-hud] .act .toolkey .tool-ic { inline-size: 26px; block-size: 13px; }
  #realm[data-hud] .act .toolkey .name { font: 600 8.5px/1 var(--hud-font); max-inline-size: 42px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.9; }
  html.shooter-hud #realm[data-hud] .act .shoot .ic-shoot { inline-size: 23px; block-size: 23px; }
  html.shooter-hud #realm[data-hud] .act .shoot .hud-lbl { font-size: 9.5px; opacity: 0.96; }
  html.shooter-hud #realm[data-hud] .act .aim .hud-lbl { font-size: 9px; }
  html.shooter-hud #realm[data-hud] .act .aim[aria-pressed="true"] { color: var(--vx-hw-cyan, #6ef7e6); }
  html.shooter-hud #realm[data-hud] .act .reload .hud-lbl { font-size: 8.5px; }
  html.shooter-hud #realm[data-hud] .act .reload.reloading { color: var(--vx-hw-amber, #ffbe66); }
  html.shooter-hud #realm[data-hud] .act .reload.empty:not(.reloading) { color: #ff8e80; }

  #realm[data-hud].open .act .toolkey { display: none; }
  html.in-interior #realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive) { display: none !important; }
  html.in-interior [data-panel="summon"] { display: none !important; }
  #realm[data-hud].choosing .act .toolkey { opacity: 0; }
  #realm[data-hud].choosing .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .drive) { visibility: hidden; }
  #realm:is([data-hud="context"], [data-hud="quiet"]) .tools { display: none; }

  /* Contextual auto-dimming when idle so the city shines through. */
  /* (quiet: each key rests at the least that keeps its words 4.5:1 over a white street, game-hud rule 24. At 0.22 Jump and
     Use could not be read over the crosswalk, #255. The slate keys rest at 0.74, Use's cobalt at 0.93.) */
  #realm[data-hud="quiet"].rest .act :is(.up, .down, .walks, .toolkey, .reload, .aim) { opacity: 0.74; }
  #realm[data-hud="quiet"].rest .act :is(.use, .shoot, .drive) { opacity: 0.93; }
  #realm[data-hud="wheel"].rest .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive) { opacity: 0.93; }
  html[data-hud="wheel"].away #realm .fold { opacity: 0.86 !important; pointer-events: auto !important; }
  html[data-hud="wheel"].away #ask:not(.open),
  html[data-hud="wheel"].away:not(.riding) [data-panel="summon"] .vx-button { opacity: 0.72 !important; pointer-events: auto !important; }
  html[data-hud].riding [data-panel="summon"] .vx-button { pointer-events: none !important; }

  /* The Settings gear alone in the top right, matching the minimap top-left. (Back to the view is in its panel, #75.) */
  html[data-hud] #realm .fold {
    top: calc(env(safe-area-inset-top, 0px) + 14px);
    right: max(14px, calc(env(safe-area-inset-right) + 14px));
    inline-size: 44px;
    block-size: 44px;
    min-inline-size: 44px;
    min-block-size: 44px;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }

  /* Servers / lobby tag on touch: tucked cleanly under the top-left minimap and street name. */
  html:not(.first)[data-hud] #realm .lobbies,
  html:not(.first)[data-hud] #lobby-tag {
    top: calc(env(safe-area-inset-top, 0px) + 128px);
    left: max(14px, calc(env(safe-area-inset-left) + 14px));
    block-size: 36px;
    min-block-size: 36px;
    padding: 0 12px;
    font-size: 12px;
    touch-action: none;
  }

  /* No Make key over play by touch (#1333): the bottom left is the floating stick's. (Opened by other means, the
     composer still opens in the middle, below.) */
  html:not(.first)[data-hud] #ask:not(.open) { display: none; }
  html:not(.first)[data-hud]:has(#ask.open) #realm .act { visibility: hidden; }
  html:not(.first)[data-hud] #ask.open {
    left: 50%;
    transform: translateX(-50%);
    width: calc(calc(100vw / var(--hud-scale, 1)) - max(28px, env(safe-area-inset-left) + env(safe-area-inset-right) + 28px));
    bottom: calc(max(14px, env(safe-area-inset-bottom) + 10px) + var(--lift, 0px));
  }

  /* Say card (.egg-line) sits cleanly in the upper sky, compact and clear of the parachute canopy. */
  html:not(.first)[data-hud] #realm .egg-line { --vx: 2px; --vx-key-size: 12px; border-top: 0; padding: 10px 12px !important; gap: 6px !important; top: calc(env(safe-area-inset-top, 0px) + 74px) !important; }
  /* (44 px to hit by a finger, #387: the card's keys, upright and on its side.) */
  html:not(.first)[data-hud] #realm .egg-line .vx-button { --vx: 2px; min-block-size: 44px; padding: 0 12px; font-size: 13px; }
  @media (orientation: landscape) {
    html[data-hud] [data-panel="wand"] { top: 68px; }
    html:not(.first)[data-hud] #realm .egg-line {
      top: calc(env(safe-area-inset-top, 0px) + 6px) !important;
      max-inline-size: calc(calc(100vw / var(--hud-scale, 1)) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 120px) !important;
      padding: 4px 10px !important;
      gap: 2px !important;
    }
    html:not(.first)[data-hud] #realm .egg-line .vx-button { min-block-size: 44px; padding: 0 10px; font-size: 12px; }
  }

  /* Wand key (non-wheel modes) & wand bar. */
  /* (Under the street's name, which stands at the top left by touch; 44 px tall to hit, game-hud rule 16.) */
  /* (138: the name's pill ends near 125, and the key's raised voxel cap needs a clear gap under it, as on its side.) */
  html[data-hud] [data-panel="wand-take"] { bottom: auto; top: calc(env(safe-area-inset-top, 0px) + 138px); left: max(14px, calc(env(safe-area-inset-left) + 14px)); }
  html[data-hud]:has(.police-hud:not([hidden]) .ph-wanted:not([hidden])) [data-panel="wand-take"] { top: calc(env(safe-area-inset-top, 0px) + 164px); }
  html:not(.first)[data-hud] [data-panel="wand-take"] button.vx-button { block-size: 44px; min-block-size: 44px; }
  html[data-hud] [data-panel="wand-take"] .vx-kbd { display: none; }
  /* (Upright with a wand key, context and quiet, under that key; with the wheel, and on its side, where it was: lower it
     was over the pie's top wedge.) */
  html[data-hud] [data-panel="wand"] { top: calc(env(safe-area-inset-top, 0px) + 100px); }
  @media (orientation: portrait) { html[data-hud]:not([data-hud="wheel"]) [data-panel="wand"] { top: calc(env(safe-area-inset-top, 0px) + 180px); } }

  /* Sky drawer open: gameplay chrome steps aside cleanly. */
  html[data-hud].drawer :is([data-panel="wand-take"], #where, #realm .lobbies, #lobby-tag, #ask:not(.open), #realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive)) { visibility: hidden; }
  html:not(.first)[data-hud] #where {
    bottom: auto !important;
    top: calc(env(safe-area-inset-top, 0px) + 107px) !important;
    left: max(16px, calc(env(safe-area-inset-left) + 16px)) !important;
    font-size: 12.5px !important;
  }
  html:not(.first)[data-hud]:has(.police-hud:not([hidden]) .ph-wanted:not([hidden])) #where {
    top: calc(env(safe-area-inset-top, 0px) + 133px) !important;
  }
  @media (orientation: landscape) {
    html:not(.first)[data-hud] #where { top: calc(env(safe-area-inset-top, 0px) + 108px) !important; }
    html:not(.first)[data-hud]:has(.police-hud:not([hidden]) .ph-wanted:not([hidden])) #where { top: calc(env(safe-area-inset-top, 0px) + 134px) !important; }
    html:not(.first)[data-hud]:has([data-panel="radio-yt"]:not([hidden])) #where { visibility: hidden; }
    /* (The street's name stands 4 px lower on its side, under the wider minimap: the wand key under it goes down with it,
       and a few px more, so its voxel cap clears the name's pill.) */
    html[data-hud] [data-panel="wand-take"] { top: calc(env(safe-area-inset-top, 0px) + 142px); }
    html[data-hud]:has(.police-hud:not([hidden]) .ph-wanted:not([hidden])) [data-panel="wand-take"] { top: calc(env(safe-area-inset-top, 0px) + 168px); }
    html:not(.first)[data-hud]:not(.driving):has([data-panel="phone-toast"].show) #where {
      max-inline-size: min(176px, calc(calc(50vw / var(--hud-scale, 1)) - max(180px, env(safe-area-inset-left, 0px) + 180px)));
      overflow: hidden;
    }
    html:not(.first)[data-hud]:not(.driving):has([data-panel="phone-toast"].show) #where > div {
      box-sizing: border-box;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-inline-size: 100%;
    }
  }

  /* (No Car key by touch, #1333: the quick menu summons one.) */
  html:not(.first)[data-hud] [data-panel="phone-trigger"] .vx-button { touch-action: none; }

  /* Riding keys (living.ts): non-drive schemes sit in a compact bottom-right column. */
  html[data-hud] [data-panel="living"] { right: calc(env(safe-area-inset-right, 0px) + 14px); bottom: calc(env(safe-area-inset-bottom, 0px) + 14px); gap: 8px; }
  html[data-hud] [data-panel="living"] .vx-button { min-inline-size: 74px; min-block-size: 44px; padding: 0 14px; display: inline-flex; align-items: center; justify-content: center; font-size: 12.5px; touch-action: none; user-select: none; -webkit-user-select: none; }

  /* Touch driving (#140): the steering and the pedals are drive-touch.ts's (.dt-cluster, placed from its layout); the
     quiet icon-only utility keys (Horn, Radio, Cam, Exit + Repair when damaged) stand along the top right. */
  html[data-hud].driving [data-panel="living"] {
    position: fixed;
    inset: 0;
    display: block;
    max-height: none;
    pointer-events: none;
  }
  html[data-hud].driving [data-panel="living"] .vx-button {
    min-inline-size: 44px;
    min-block-size: 44px;
    padding: 0;
    pointer-events: auto;
  }
  /* The utility keys are solid caps, awake or at rest (#255: at 0.78 to 0.92 the street showed through them). */
  html[data-hud].driving [data-panel="living"] .vx-button .vx-label {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  html[data-hud].driving [data-panel="living"] .vx-button .hud-lbl { display: none; }
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button:is([data-act="gas"], [data-act="brake"], [data-act="drift"], [data-act="boost"]) .vx-label {
    flex-direction: column;
    gap: 2px;
  }
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button:is([data-act="gas"], [data-act="brake"], [data-act="drift"], [data-act="boost"]) .hud-lbl {
    display: block;
    font: 700 9px/1 var(--hud-font);
    letter-spacing: 0.02em;
    opacity: 0.92;
  }
  html[data-hud].driving [data-panel="living"] [data-act="seat"] { display: none !important; }
  html[data-hud].driving [data-panel="living"] [data-act="repair"][hidden] { display: none !important; }

  /* Top-right quiet utility rail (portrait: clean row below drive-hud & Settings gear; landscape: beside Settings gear). */
  html[data-hud].driving [data-panel="living"] .drive-util {
    position: absolute;
    top: calc(env(safe-area-inset-top, 0px) + 88px);
    right: max(14px, calc(env(safe-area-inset-right, 0px) + 14px));
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 8px;
    pointer-events: none;
  }
  html[data-hud].driving [data-panel="living"] .drive-util .vx-button {
    inline-size: 44px;
    block-size: 44px;
  }
  html[data-hud].driving [data-panel="living"] .drive-util [data-act="repair"] {
    position: fixed;
    top: calc(env(safe-area-inset-top, 0px) + 140px);
    right: max(14px, calc(env(safe-area-inset-right, 0px) + 14px));
  }
  /* Keep the street name under the minimap on portrait while driving, ending in an ellipsis rather than clipped mid-glyph. */
  @media (orientation: portrait) {
    html:not(.first)[data-hud].driving #where {
      display: block;
      top: calc(env(safe-area-inset-top, 0px) + 139px) !important;
      left: max(14px, calc(env(safe-area-inset-left, 0px) + 14px)) !important;
      max-inline-size: calc(calc(100vw / var(--hud-scale, 1)) - 82px);
      overflow: hidden;
    }
    html:not(.first)[data-hud].driving #where > div {
      box-sizing: border-box;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-inline-size: 100%;
    }
  }
  @media (orientation: landscape) {
    /* (Riding a thing not driven: its keys in a block two rows high from the right edge, Up over Down by the thumb and the
       rest beside them. Laid by a count that took the hidden Seat for a key, Get off stood alone at the bottom left, #255.) */
    html[data-hud].riding:not(.driving) [data-panel="living"] { display: grid; grid-auto-flow: column; grid-template-rows: repeat(2, auto); direction: rtl; gap: 10px; }
    html[data-hud].riding:not(.driving) [data-panel="living"] > * { direction: ltr; }
    html[data-hud].riding:not(.driving) [data-panel="living"] > [data-act="up"] { order: -1; }
    html[data-hud].driving [data-panel="living"] .drive-util {
      top: calc(env(safe-area-inset-top, 0px) + 14px);
      right: calc(max(14px, env(safe-area-inset-right, 0px) + 14px) + 110px);
    }
    html[data-hud].driving [data-panel="living"] .drive-util [data-act="repair"] {
      top: calc(env(safe-area-inset-top, 0px) + 66px);
      right: max(14px, calc(env(safe-area-inset-right, 0px) + 14px));
    }
  }
}

/* ── UI v1 by touch (#1333, the owner's refs 50, 54 and 55): chamfered octagonal lenses of frosted smoked glass ──
   Every touch key (the thumb arc, the get-in lens, Radio, Phone and Settings, the driving clusters and the driving
   rail) is one lens: no voxel plate behind it, a hairline rim in the player's Finish & Fittings enclosure (#1351), and
   ~60% smoked glass that blurs the street behind it (so 9 px words over a white street keep 4.5:1, game-hud rule 24).
   The octagon is painted on a child (.hud-lens, play-hud.ts lensUp and drive-touch.ts), never clipped on the key
   itself: the key's whole box still takes the thumb, corners included. A press lights the rim, sinks the lens to 0.96
   and blooms its accent inside it (Ice Cyan Boost, Vermilion Brake, Emerald Gas), seen past the thumb (game-hud rule 17). */
html .hud-lens { display: none; }
@keyframes rt-wave { from { transform: scaleY(0.22); } to { transform: scaleY(1); } }
@media (pointer: coarse) {
  html[data-hud] {
    --m-top: calc(env(safe-area-inset-top, 0px) + 14px);
    --m-right: calc(env(safe-area-inset-right, 0px) + 14px);
    --m-left: calc(env(safe-area-inset-left, 0px) + 14px);
    --m-map-w: 120px;
    --m-map-h: 60px;
    --lens-glass: rgb(18 24 30 / 0.6);
    --lens-solid: rgb(22 27 33);
    --lens-rim: rgb(206 226 238 / 0.5);
    --lens-rim-lo: rgb(206 226 238 / 0.16);
  }
  html[data-hud][data-vx-enclosure="graphite-walnut"] { --lens-glass: rgb(18 18 20 / 0.62); --lens-solid: rgb(18 18 20); --lens-rim: rgb(197 166 109 / 0.58); --lens-rim-lo: rgb(197 166 109 / 0.2); }
  html[data-hud][data-vx-enclosure="smoke-poly"] { --lens-glass: rgb(16 24 34 / 0.6); --lens-solid: rgb(16 24 34); --lens-rim: rgb(174 204 223 / 0.58); --lens-rim-lo: rgb(174 204 223 / 0.2); }
  html[data-hud][data-vx-enclosure="walnut-bronze"] { --lens-glass: rgb(43 32 24 / 0.64); --lens-solid: rgb(43 32 24); --lens-rim: rgb(224 194 122 / 0.62); --lens-rim-lo: rgb(197 166 109 / 0.22); }
  html[data-hud][data-vx-enclosure="forged-carbon"] { --lens-glass: rgb(24 26 29 / 0.62); --lens-solid: rgb(24 26 29); --lens-rim: rgb(195 203 208 / 0.56); --lens-rim-lo: rgb(186 193 197 / 0.18); }
  html[data-hud][data-vx-enclosure="glazed-ceramic"] { --lens-glass: rgb(30 29 26 / 0.6); --lens-solid: rgb(30 29 26); --lens-rim: rgb(255 255 245 / 0.82); --lens-rim-lo: rgb(255 255 245 / 0.26); }
  html[data-hud][data-vx-enclosure="jade-poly"] { --lens-glass: rgb(6 40 37 / 0.6); --lens-solid: rgb(6 40 37); --lens-rim: rgb(227 194 124 / 0.62); --lens-rim-lo: rgb(120 210 196 / 0.22); }
  html[data-hud][data-vx-enclosure="purple-poly"] { --lens-glass: rgb(34 20 54 / 0.6); --lens-solid: rgb(34 20 54); --lens-rim: rgb(227 194 124 / 0.62); --lens-rim-lo: rgb(196 170 226 / 0.22); }
  @media (orientation: landscape) { html[data-hud] { --m-map-w: 132px; --m-map-h: 66px; } }

  /* The key: a clear box the size of its hit area, its words and picture over the lens. */
  /* (The lens's defaults weigh nothing, so a key's own chamfer and accent below win: inside :is() the #realm selector
     made them outweigh Gas, Brake and Boost, which all bloomed white.) */
  :where(#realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), html[data-hud] #realm .fold, html[data-hud] :is([data-panel="phone-trigger"], [data-panel="radio-trigger"]) .vx-button, html[data-hud].driving [data-panel="living"] .vx-button) {
    --lens-c: 12px;
    --lens-accent: transparent;
    --lens-accent-on: rgb(255 255 255 / 0.2);
  }
  :is(#realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), html[data-hud] #realm .fold, html[data-hud] :is([data-panel="phone-trigger"], [data-panel="radio-trigger"]) .vx-button, html[data-hud].driving [data-panel="living"] .vx-button) {
    background: transparent;
    box-shadow: none;
    border: 0;
    border-radius: 0;
    transform: none;
    color: #f2f6f9;
    text-shadow: 0 1px 2px rgb(0 0 0 / 0.72);
  }
  :is(#realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), html[data-hud] #realm .fold, html[data-hud] :is([data-panel="phone-trigger"], [data-panel="radio-trigger"]) .vx-button, html[data-hud].driving [data-panel="living"] .vx-button)::before { content: none; }
  :is(#realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), html[data-hud] #realm .fold, html[data-hud] :is([data-panel="phone-trigger"], [data-panel="radio-trigger"]) .vx-button, html[data-hud].driving [data-panel="living"] .vx-button) > .vx-canvas { display: none !important; }
  :is(#realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), html[data-hud] #realm .fold, html[data-hud] :is([data-panel="phone-trigger"], [data-panel="radio-trigger"]) .vx-button, html[data-hud].driving [data-panel="living"] .vx-button) > :not(.hud-lens, .ph-trig-badge, .rt-trig-dot) { position: relative; z-index: 1; }
  html[data-hud] #realm .fold[data-vx-icon="gear"]::after { content: none; }
  html[data-hud] .ph-trig-badge { z-index: 2; pointer-events: none; background: #e63116; color: white; }
  html[data-hud] .hud-lens {
    --c: var(--lens-c);
    --r: var(--lens-rim);
    --rl: var(--lens-rim-lo);
    --g: var(--lens-glass);
    --t: 1px;
    display: block;
    position: absolute;
    inset: 0;
    z-index: 0;
    pointer-events: none;
    clip-path: polygon(var(--c) 0, calc(100% - var(--c)) 0, 100% var(--c), 100% calc(100% - var(--c)), calc(100% - var(--c)) 100%, var(--c) 100%, 0 calc(100% - var(--c)), 0 var(--c));
    background:
      linear-gradient(135deg, transparent 50%, var(--r) 50% calc(50% + var(--t)), transparent 0) top left / var(--c) var(--c) no-repeat,
      linear-gradient(225deg, transparent 50%, var(--r) 50% calc(50% + var(--t)), transparent 0) top right / var(--c) var(--c) no-repeat,
      linear-gradient(45deg, transparent 50%, var(--rl) 50% calc(50% + var(--t)), transparent 0) bottom left / var(--c) var(--c) no-repeat,
      linear-gradient(315deg, transparent 50%, var(--rl) 50% calc(50% + var(--t)), transparent 0) bottom right / var(--c) var(--c) no-repeat,
      linear-gradient(var(--r), var(--r)) top / 100% var(--t) no-repeat,
      linear-gradient(var(--rl), var(--rl)) bottom / 100% var(--t) no-repeat,
      linear-gradient(var(--r), var(--rl)) left / var(--t) 100% no-repeat,
      linear-gradient(var(--r), var(--rl)) right / var(--t) 100% no-repeat,
      radial-gradient(90% 70% at 50% 100%, var(--lens-accent), transparent 72%),
      linear-gradient(180deg, rgb(255 255 255 / 0.12), rgb(255 255 255 / 0) 46%),
      var(--g);
    backdrop-filter: blur(10px) saturate(1.3);
    -webkit-backdrop-filter: blur(10px) saturate(1.3);
    transition: transform 0.08s ease-out;
  }
  /* (Reduced transparency, by the OS or the Comfort switch: the same lens, opaque. The floating stick is not a lens and
     stays hollow.) */
  html[data-hud][data-vx-solid="1"] .hud-lens { --g: var(--lens-solid); backdrop-filter: none; -webkit-backdrop-filter: none; }
  @media (prefers-reduced-transparency: reduce) { html[data-hud] .hud-lens { --g: var(--lens-solid); backdrop-filter: none; -webkit-backdrop-filter: none; } }
  /* Pressed: the rim brightens, the lens sinks to 0.96, its accent blooms inside it. */
  :is(#realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), html[data-hud] #realm .fold, html[data-hud] :is([data-panel="phone-trigger"], [data-panel="radio-trigger"]) .vx-button, html[data-hud].driving [data-panel="living"] .vx-button):is(:active, [aria-pressed="true"], .hud-down) {
    --lens-accent: var(--lens-accent-on);
  }
  :is(#realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), html[data-hud] #realm .fold, html[data-hud] :is([data-panel="phone-trigger"], [data-panel="radio-trigger"]) .vx-button, html[data-hud].driving [data-panel="living"] .vx-button):is(:active, [aria-pressed="true"], .hud-down) > * {
    transform: scale(0.96);
  }
  :is(#realm[data-hud] .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), html[data-hud] #realm .fold, html[data-hud] :is([data-panel="phone-trigger"], [data-panel="radio-trigger"]) .vx-button, html[data-hud].driving [data-panel="living"] .vx-button):is(:active, [aria-pressed="true"], .hud-down) > .hud-lens {
    --r: color-mix(in srgb, var(--lens-rim), #fff 40%);
    --rl: color-mix(in srgb, var(--lens-rim-lo), #fff 30%);
  }
  @media (prefers-reduced-motion: reduce) { html[data-hud] .hud-lens { transition: none; } }

  /* (Resting keys dim their lens and words, not the key: an opacity under 1 on the key would cut the lens off from the
     street behind it, and its frosting with it.) */
  #realm[data-hud]:is([data-hud="wheel"], [data-hud="quiet"]).rest .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive) { opacity: 1; }
  #realm[data-hud="wheel"].rest .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive) > * { opacity: 0.93; }
  #realm[data-hud="quiet"].rest .act :is(.up, .down, .walks, .toolkey, .reload, .aim) > * { opacity: 0.74; }
  #realm[data-hud="quiet"].rest .act :is(.use, .shoot, .drive) > * { opacity: 0.93; }

  /* The thumb arc's chamfers by size, and Shoot, the one primary: Vermilion glass with its glow. */
  #realm[data-hud] .act :is(.use, .shoot) { --lens-c: 17px; }
  #realm[data-hud] .act .drive { --lens-c: 15px; --lens-accent: rgb(75 232 255 / 0.16); --lens-accent-on: rgb(75 232 255 / 0.5); }
  #realm[data-hud] .act .shoot { --lens-accent-on: rgb(255 214 190 / 0.5); filter: drop-shadow(0 0 7px rgb(255 79 36 / 0.5)); }
  #realm[data-hud] .act .shoot > .hud-lens { --g: rgb(255 79 36 / 0.84); --r: rgb(255 196 176 / 0.85); --rl: rgb(140 34 12 / 0.7); }
  html[data-hud][data-vx-solid="1"] #realm[data-hud] .act .shoot > .hud-lens { --g: rgb(232 66 28); }
  @media (prefers-reduced-transparency: reduce) { #realm[data-hud] .act .shoot > .hud-lens { --g: rgb(232 66 28); } }

  /* ── Top right on foot: Radio, Phone, Settings in one row; under them the weapon strip (while armed), then the stars ── */
  html[data-hud] #realm .fold { top: var(--m-top); right: var(--m-right); }
  html[data-hud] #realm .fold .hud-ic { inline-size: 20px; block-size: 20px; }
  html[data-hud]:not(.first) [data-panel="phone-trigger"] { position: fixed; top: var(--m-top); right: calc(var(--m-right) + 52px); left: auto; bottom: auto; }
  html[data-hud]:not(.first) [data-panel="radio-trigger"]:not(.podium-radio) { position: fixed; top: var(--m-top); right: calc(var(--m-right) + 104px); left: auto; bottom: auto; }
  html[data-hud]:not(.first) :is([data-panel="phone-trigger"] .ph-trig, [data-panel="radio-trigger"]:not(.podium-radio) .rt-trig) { position: relative; width: 44px; height: 44px; min-width: 44px; min-height: 44px; padding: 0; justify-content: center; }
  /* Radio is the waveform (|||): its bars move while music plays and rest dim while it is off. Driving, the rail has it. */
  html[data-hud]:not(.first) [data-panel="radio-trigger"] .rt-trig :is(.rt-trig-ic, .rt-trig-lbl, .rt-trig-kbd, .rt-trig-dot) { display: none; }
  html[data-hud].driving [data-panel="radio-trigger"]:not(.podium-radio) { display: none !important; }
  html[data-hud] .rt-wave { display: inline-flex; align-items: center; gap: 2px; inline-size: auto; block-size: 18px; }
  html[data-hud] .rt-wave i { display: block; inline-size: 2.5px; block-size: 100%; border-radius: 1px; background: currentColor; opacity: 0.55; transform: scaleY(var(--h, 0.5)); }
  html[data-hud] .rt-wave i:nth-child(1) { --h: 0.34; animation-delay: -0.5s; }
  html[data-hud] .rt-wave i:nth-child(2) { --h: 0.7; animation-delay: -0.15s; }
  html[data-hud] .rt-wave i:nth-child(3) { --h: 1; animation-delay: -0.7s; }
  html[data-hud] .rt-wave i:nth-child(4) { --h: 0.6; animation-delay: -0.3s; }
  html[data-hud] .rt-wave i:nth-child(5) { --h: 0.3; animation-delay: -0.85s; }
  html[data-hud] .is-radio-on .rt-wave i { opacity: 1; }
  html[data-hud]:has([data-panel="radio-trigger"] .rt-trig.playing) .rt-wave i { opacity: 1; animation-name: rt-wave; animation-duration: 0.46s; animation-timing-function: ease-in-out; animation-iteration-count: infinite; animation-direction: alternate; }
  @media (prefers-reduced-motion: reduce) { html[data-hud] .rt-wave i { animation: none !important; } }
  html[data-vx-motion="reduce"] .rt-wave i { animation: none !important; }
  /* The weapon strip (#1376's slim pod, one line) under the row, hidden while holstered; by touch it is a read-out
     (the weapon key at the bottom right opens the wheel), so it takes no touch. The shooter's own read-out is the
     desk's other styles' only (#1333: on its side it stood under the centred arrival banner). */
  html:not(.first)[data-hud="wheel"] #realm .held { top: calc(var(--m-top) + 52px); right: var(--m-right); pointer-events: none; }
  /* Upright, a person's Greet / Antagonize stands just over the thumb arc (Aim's top is 164 px over the margin) and
     under the picture's middle third, not beside Shoot: there social.ts moved it under Shoot, onto the home indicator
     (test/hud-popups.mjs). */
  @media (orientation: portrait) { html[data-hud]:not(.driving) .vw-social-prompt { bottom: calc(env(safe-area-inset-bottom, 0px) + 14px + 172px); } }
  html[data-hud="wheel"] #realm [data-panel="ammo-vitals"] { display: none !important; }
  html[data-hud]:not(.driving) .police-hud .ph-wanted { left: auto; right: var(--m-right); top: calc(var(--m-top) + 86px); width: auto; }
  html[data-hud]:not(.driving):is(.holstered, :not([data-hud="wheel"])) .police-hud .ph-wanted { top: calc(var(--m-top) + 52px); }

  /* ── Top left: the 2:1 minimap, health right under it (a hit in the last 10 s, or below half, police-ui.ts),
     driving the stars under that ── */
  html[data-hud]:not(.first):not(.map-open) #minimap { top: var(--m-top); left: var(--m-left); width: var(--m-map-w); height: var(--m-map-h); }
  html[data-hud] .police-hud .ph-health { top: calc(var(--m-top) + var(--m-map-h) + 6px); left: var(--m-left); width: var(--m-map-w); box-sizing: border-box; }
  html[data-hud].driving .police-hud .ph-wanted { top: calc(var(--m-top) + var(--m-map-h) + 25px); left: var(--m-left); right: auto; }
  /* Driving, the street's name is a pod in the minimap's column under the stars (ref 54), cut with an ellipsis: wider,
     it met the camera's name and the hint under the tachometer. */
  html:not(.first)[data-hud].driving #where { max-inline-size: var(--m-map-w) !important; overflow: hidden; }
  html:not(.first)[data-hud].driving #where > div { box-sizing: border-box; max-inline-size: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  /* ── Driving (refs 54, 55): the rail in the top right ──
     A narrow screen uses two rows of three. At 375px and up the lower row fits four
     full 44px targets next to the dial. Landscape keeps the six keys on one row. */
  html[data-hud].driving [data-panel="living"] .drive-util { top: calc(var(--m-top) + 52px); right: var(--m-right); gap: 8px; }
  html[data-hud].driving [data-panel="living"] .drive-util .vx-button { position: relative; inline-size: 44px; block-size: 44px; }
  /* (After the line above, which weighs the same: placed first, Exit stayed in the row and stood on Horn.) */
  html[data-hud].driving [data-panel="living"] .drive-util [data-act="leave"] { position: fixed; top: var(--m-top); right: calc(var(--m-right) + 104px); }
  html[data-hud].driving [data-panel="living"] .drive-util [data-act="repair"] { position: fixed; top: calc(var(--m-top) + 104px); right: var(--m-right); }
  html[data-hud].driving [data-panel="living"] .drive-util [data-act="repair"] { --lens-accent: rgb(255 79 36 / 0.32); color: #ffb4a2; }
  @media (orientation: portrait) {
    /* The station notice is itself a link to the library. Keep it below
       both rows so tapping then holding Radio reaches the same control. */
    html[data-hud].driving:not(.first) [data-panel="radio-toast"] { top: calc(var(--m-top) + 104px); }
    html[data-hud].driving:has(.drive-util [data-act="repair"]:not([hidden])) [data-panel="radio-toast"] { top: calc(var(--m-top) + 156px); }
  }
  @media (orientation: portrait) and (min-width: 375px) {
    html[data-hud].driving {
      --m-left: calc(env(safe-area-inset-left, 0px) + 8px);
      --m-map-w: clamp(90px, calc(100vw / var(--hud-scale, 1) - 292px), 124px);
      --m-map-h: calc(var(--m-map-w) / 2);
    }
    html[data-hud].driving [data-panel="drive-hud"] {
      left: calc(var(--m-left) + var(--m-map-w) + 5px);
      --dh-size: clamp(76px, calc(100vw / var(--hud-scale, 1) - 314px), 86px);
    }
    html[data-hud].driving [data-panel="living"] .drive-util { top: calc(var(--m-top) + 46px); gap: 0; }
    html[data-hud].driving [data-panel="living"] .drive-util [data-act="leave"] { position: relative; top: auto; right: auto; }
    html[data-hud].driving .ph-trig-badge { top: 0; right: 0; }
    html[data-hud].driving :is(.drive-util .vx-button, .ph-trig, #realm .fold) > .hud-lens {
      inset: 4px; --lens-c: 10px;
    }
  }
  @media (orientation: landscape) {
    html[data-hud]:not(.driving):not(.in-interior) #notices { max-width: min(35vw / var(--hud-scale, 1), 284px); }
    /* (A notice and a phone message at the wheel start just right of the tachometer, under the rail: centred, they met
       the dial docked beside the minimap. test/hud-popups.mjs.) */
    html[data-hud].driving:not(.in-interior) #notices { left: calc(var(--m-left) + 232px); transform: none; align-items: flex-start; }
    html[data-hud].driving:not(.in-interior) [data-panel="phone-toast"] { left: calc(var(--m-left) + 232px); transform: translateY(-12px) scale(0.95); transform-origin: left top; }
    html[data-hud].driving:not(.in-interior) [data-panel="phone-toast"].show { transform: none; }
    html[data-hud].driving [data-panel="living"] .drive-util { top: var(--m-top); right: calc(var(--m-right) + 156px); }
    html[data-hud].driving [data-panel="living"] .drive-util [data-act="repair"] { top: calc(var(--m-top) + 52px); }
    /* The garage's goal line (garage-ui.ts) stands in the top row between the dial and Horn: centred on the screen it
       stood on Horn. (232 px in from the left clears the dial; the rail's Horn is 304 px in from the right.) Two lines,
       the address cut with an ellipsis where it is narrow: wrapped, it hung into the notices' band under the row. */
    html[data-hud].driving #garage-goal { top: var(--m-top); left: calc(var(--m-left) + 232px); right: calc(var(--m-right) + 312px); inline-size: fit-content; max-inline-size: calc(100vw / var(--hud-scale, 1) - var(--m-left) - var(--m-right) - 544px); margin-inline: auto; transform: none; padding: 6px 8px 7px; }
    html[data-hud].driving #garage-goal :is(b, span) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    html[data-hud].driving #garage-goal b { letter-spacing: 0.06em; }
  }

  /* ── Driving: the thumb clusters (drive-touch.ts lays them out): the same lenses, with their accents ── */
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button { --lens-c: 15px; }
  html[data-hud].driving [data-panel="living"] .dt-cluster :is([data-act="left"], [data-act="right"]) { --lens-c: 20px; }
  html[data-hud].driving [data-panel="living"] .dt-cluster [data-act="gas"] { --lens-c: 18px; --lens-accent: rgb(46 229 120 / 0.26); --lens-accent-on: rgb(46 229 120 / 0.62); }
  html[data-hud].driving [data-panel="living"] .dt-cluster [data-act="gas"] .hud-ic { color: #e6fff0; }
  html[data-hud].driving [data-panel="living"] .dt-cluster [data-act="brake"] { --lens-accent-on: rgb(255 71 38 / 0.6); }
  html[data-hud].driving [data-panel="living"] .dt-cluster [data-act="brake"] .hud-ic { color: #f4f1ea; }
  html[data-hud].driving [data-panel="living"] .dt-cluster [data-act="boost"] { --lens-accent: rgb(75 232 255 / 0.16); --lens-accent-on: rgb(75 232 255 / 0.62); color: #4be8ff; }
  html[data-hud].driving [data-panel="living"] .dt-cluster [data-act="boost"] > .hud-lens { --r: rgb(75 232 255 / 0.78); --rl: rgb(75 232 255 / 0.34); }
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button[data-act="boost"] .hud-lbl { font: 700 14px/1 var(--hud-font); letter-spacing: 0.01em; text-shadow: 0 0 8px rgb(75 232 255 / 0.55); }
  /* The kit can wrap a key's legend after first paint. Keep the icon and
     text on the same axis before and after that handover. */
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button:is([data-act="brake"], [data-act="drift"], [data-act="gas"]) {
    flex-direction: column; gap: 4px;
  }
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button[data-act="gas"] :is(.vx-label, .hud-ic) { flex-shrink: 0; }
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button[data-act="gas"] .hud-ic { inline-size: 37px; block-size: 43px; }
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button[data-act="boost"],
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button[data-act="boost"] .vx-label {
    flex-direction: row; gap: 8px; color: #6ceaff;
  }
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button[data-act="boost"] :is(.hud-ic, .hud-lbl) { color: #6ceaff; }
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button:is([data-act="gas"], [data-act="brake"], [data-act="drift"]) .hud-lbl { font-size: 11px; }
  html[data-hud].driving [data-panel="living"] .dt-cluster .vx-button:is([data-act="left"], [data-act="right"]) .hud-ic { inline-size: 36px; block-size: 36px; }
}
/* ── Quick World & Sandbox Menu (KeyK / D-pad ->): zero HUD clutter at rest, slim top-left hardware plate when open ── */
html.quick-menu-open #over > #cues,
html.quick-menu-open #realm .cues,
html.quick-menu-open #aim { visibility: hidden !important; }
#realm .quick-menu[hidden] { display: none !important; }
#realm .quick-menu {
  position: fixed;
  z-index: 9;
  left: max(14px, env(safe-area-inset-left, 0px));
  top: max(52px, calc(env(safe-area-inset-top, 0px) + 52px));
  inline-size: min(276px, calc(calc(100vw / var(--hud-scale, 1)) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 28px));
  max-block-size: calc(100dvh / var(--hud-scale, 1) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 188px);
  display: flex;
  flex-direction: column;
  padding: 3.5px;
  border-radius: 8px;
  background: var(--vx-hw-bezel, linear-gradient(180deg, #52636e 0%, #3a4a54 7%, #2e3b44 93%, #1e272e 100%));
  border: 1px solid var(--vx-hw-rim-hi, rgb(196 222 236 / 0.34));
  box-shadow: 0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.28)) inset, 0 14px 32px rgb(0 0 0 / 0.56);
  color: var(--vx-hw-ink, #e8eef2);
  font-family: var(--hud-font);
  pointer-events: auto;
}
#realm .quick-menu .qm-plate {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 11px 8px;
  min-block-size: 0;
  flex: 1 1 auto;
  overflow: hidden;
  border-radius: 5.5px;
  background-image: var(--vx-hw-face, linear-gradient(180deg, #27343d 0%, #1b242b 100%));
  background-color: #1b242b;
}
#realm .quick-menu .qm-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-block-end: 6px;
  border-block-end: 1px solid var(--vx-hw-rule, rgb(180 206 222 / 0.16));
  flex: none;
}
#realm .quick-menu .qm-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
  font: 600 10.5px/1.15 var(--vx-mono, ui-monospace, monospace);
  letter-spacing: 0.09em;
  text-transform: uppercase;
  color: var(--vx-hw-ink, #e8eef2);
}
#realm .quick-menu .qm-bind-pill {
  padding: 2px 5px;
  border-radius: 3px;
  background: #0a0e12;
  color: var(--vx-hw-cyan, #6ef7e6);
  font: 700 9.5px/1.1 var(--vx-mono, ui-monospace, monospace);
  border: 1px solid rgb(110 247 230 / 0.26);
}
#realm .quick-menu .qm-close {
  inline-size: 26px;
  block-size: 26px;
  padding: 0;
  flex: none;
  border: 0;
  border-radius: 4px;
  background: var(--vx-hw-cap-top, #2e3942);
  color: var(--vx-hw-cap-ink, #eef2f5);
  font: 600 15px/1 var(--hud-font);
  cursor: pointer;
}
#realm .quick-menu .qm-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  min-block-size: 0;
  padding-inline-end: 2px;
  scrollbar-width: thin;
}
#realm .quick-menu .qm-sec {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
#realm .quick-menu .qm-sec-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font: 600 9.5px/1.15 var(--vx-mono, ui-monospace, monospace);
  letter-spacing: 0.085em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim, #9eb0bc);
}
#realm .quick-menu .qm-clock {
  font: 700 10px/1 var(--vx-mono, ui-monospace, monospace);
  color: var(--vx-hw-amber, #ffbe66);
  font-variant-numeric: tabular-nums;
}
#realm .quick-menu .qm-offers,
#realm .quick-menu .qm-world-grid {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
#realm .quick-menu .qm-row-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
}
#realm .quick-menu .qm-btn {
  appearance: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 7px;
  inline-size: 100%;
  min-block-size: 30px;
  padding: 5px 8px;
  border: 1px solid rgb(196 222 236 / 0.16);
  border-radius: 4.5px;
  background: var(--vx-hw-cap-top, linear-gradient(180deg, #323e47 0%, #242d34 100%));
  color: var(--vx-hw-cap-ink, #eef2f5);
  font: 600 11.5px/1.2 var(--hud-font);
  text-align: start;
  cursor: pointer;
  touch-action: manipulation;
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.1) inset, 0 1.5px 0 var(--vx-hw-cap-side, #12171b);
}
#realm .quick-menu .qm-btn.is-on,
#realm .quick-menu .qm-btn[aria-pressed="true"] {
  border-color: var(--vx-hw-cyan, #6ef7e6);
  box-shadow: 0 0 0 1px rgb(110 247 230 / 0.45), 0 1px 0 rgb(180 255 248 / 0.2) inset;
}
#realm .quick-menu .qm-btn:focus-visible,
#realm .quick-menu .qm-close:focus-visible {
  outline: 2px solid var(--vx-hw-cyan, #6ef7e6);
  outline-offset: 2px;
}
@media (hover: hover) and (pointer: fine) {
  #realm .quick-menu .qm-btn:hover,
  #realm .quick-menu .qm-close:hover { filter: brightness(1.1); }
}
#realm .quick-menu .qm-btn-main {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-inline-size: 0;
  flex: 1 1 auto;
}
#realm .quick-menu .qm-lbl {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#realm .quick-menu .qm-kbd {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: 20px;
  block-size: 18px;
  padding: 0 4px;
  border-radius: 3px;
  background: #0a0e12;
  border: 1px solid rgb(196 222 236 / 0.22);
  color: var(--vx-hw-cyan, #6ef7e6);
  font: 700 10px/1 var(--vx-mono, ui-monospace, monospace);
}
#realm .quick-menu .qm-tag {
  flex: none;
  padding: 1px 5px;
  border-radius: 3px;
  background: rgb(255 255 255 / 0.08);
  color: var(--vx-hw-ink-dim, #9eb0bc);
  font: 600 9.5px/1.2 var(--vx-mono, ui-monospace, monospace);
  text-transform: uppercase;
}
#realm .quick-menu .qm-empty {
  margin: 0;
  padding: 6px 8px;
  border-radius: 4px;
  background: rgb(10 14 18 / 0.45);
  color: var(--vx-hw-ink-dim, #9eb0bc);
  font: 500 11px/1.3 var(--hud-font);
}
#realm .quick-menu .qm-foot {
  padding-block-start: 5px;
  border-block-start: 1px solid var(--vx-hw-rule, rgb(180 206 222 / 0.16));
  font: 500 9.5px/1.2 var(--vx-mono, ui-monospace, monospace);
  color: var(--vx-hw-ink-dim, #9eb0bc);
  flex: none;
}
@media (pointer: coarse) {
  #realm .quick-menu .qm-btn { min-block-size: 44px; padding: 6px 10px; }
  #realm .quick-menu .qm-close { inline-size: 36px; block-size: 36px; }
}
@media (max-height: 520px) {
  #realm .quick-menu {
    top: max(10px, env(safe-area-inset-top, 0px));
    max-block-size: calc(calc(100dvh / var(--hud-scale, 1)) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 20px);
  }
}
@media (prefers-reduced-transparency: reduce) {
  #realm .quick-menu,
  #realm .quick-menu .qm-plate { background: #1a232a; }
}
html[data-vx-solid="1"] #realm .quick-menu,
html[data-vx-solid="1"] #realm .quick-menu .qm-plate { background: #1a232a; }
`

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

export function playHud(o: {
  ui: { root: HTMLElement; readonly kit: Kit | null }
  me: Me
  input: Input
  /** Where a place in the world (the eye's cells) is on the screen, or null behind the eye. */
  project(at: readonly [number, number, number]): [number, number] | null
  /** The eye's cells to a body's: 1, or more with ?fine. */
  fine: number
  tools: readonly string[]
  tool(): number
  pickTool(i: number): void
  /** Called every frame with the gap since the last, ms. */
  watch(each: (gap: number) => void): void
  /** Whether the visitor is in (the first view is over). */
  engaged(): boolean
  /** The wand (wand.ts), held or not: with the wheel it is chosen as the tools are, the last of them. */
  wand?: { held: boolean }
  /** While riding (living.ts): the corners of the thing ridden (cells), which are kept clear as the body is; none with the eye in the seat. Null on foot. */
  vehicle?: () => readonly (readonly [number, number, number])[] | null
  /** Initial opt-in Experimental tools state (defaults to saved user pref). */
  experimental?: boolean
  /** Optional Hands instance for Quick Menu sandbox offers (falls back to global engine.hands). */
  hands?: Hands | null
  /** Optional Quick Menu world/vehicle action callbacks (fall back to global engine APIs). */
  quickActions?: QuickMenuActions
}): PlayHud {
  const asked = new URLSearchParams(location.search).get('hud')
  const mode: HudMode = (HUDS as readonly string[]).includes(asked ?? '') ? (asked as HudMode) : 'wheel'
  const root = o.ui.root, html = document.documentElement

  /** Boxes round what is drawn of the body (CSS px): the figure, and under a canopy its lines and its dome, each turned as it faces. */
  const parts = (): Box[] => {
    const ridden = o.vehicle?.()
    if (ridden) {
      const seen = ridden.map((c) => o.project(c))
      if (!seen.length || seen.some((p) => !p)) return []
      const xs = seen.map((p) => p![0]), ys = seen.map((p) => p![1])
      return [{ left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }]
    }
    const f = o.me.feet
    if (!f || o.me.view === 'head' || o.me.scoped) return []
    const ax = Math.cos(f.yaw), az = Math.sin(f.yaw), fx = Math.sin(f.yaw), fz = -Math.cos(f.yaw)
    /** A box about the feet (cells: 10 cm): so wide either side, so deep before and behind, from one height to another. */
    const canopied = () => {
      const hands = 22, skirt = 10.5 + CHUTE.skirt, wide = CHUTE.across / 2 + 1, deep = CHUTE.deep / 2 + 1, out = [shown(4, 3, -1, 23), shown(wide, deep, skirt, skirt + CHUTE.high + 1.5)]
      for (let k = 1; k <= 4; k++) out.push(shown(3 + (wide - 3) * k / 4, 3 + (deep - 3) * k / 4, hands + (skirt - hands) * (k - 1) / 4, hands + (skirt - hands) * k / 4))
      return out
    }
    const shown = (wide: number, deep: number, lo: number, hi: number): Box | null => {
      let box: Box | null = null
      for (const sw of [-wide, wide]) for (const dy of [lo, hi]) for (const sd of [-deep, deep]) {
        const p = o.project([(f.at[0] + ax * sw + fx * sd) * o.fine, (f.at[1] + dy) * o.fine, (f.at[2] + az * sw + fz * sd) * o.fine])
        if (!p) continue
        box = box ? { left: Math.min(box.left, p[0]), top: Math.min(box.top, p[1]), right: Math.max(box.right, p[0]), bottom: Math.max(box.bottom, p[1]) } : { left: p[0], top: p[1], right: p[0], bottom: p[1] }
      }
      return box
    }
    // Arms and legs out in a fall; under a canopy the arms up to its lines, the lines, and the dome (people.ts
    // `CHUTE`) over the chest, which hangs about 10.5 cells over the feet. The lines spread from the hands (22 cells
    // up) to the skirt: four boxes, each as wide as they are at its top, follow them closer than one would.
    // (Measured against pictures of it: standing it is 0.5 m across, in a fall 1.1 m with its arms out.)
    const boxes = o.me.canopy ? canopied() : o.me.aloft ? [shown(6, 3, -3, 20)] : [shown(3, 2, -1, 20)]
    return boxes.filter((b): b is Box => !!b)
  }
  const body = (): Box | null => {
    const all = parts()
    return all.length ? all.reduce((a, b) => ({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) })) : null
  }
  root.dataset.hud = mode
  html.dataset.hud = mode
  const style = document.createElement('style')
  style.textContent = STYLE
  watchHudScale()
  document.head.append(style)
  const coarse = matchMedia('(pointer: coarse)')
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const short = (name: string) => name === 'Lightsaber' ? 'Saber' : name

  // ── The safe area, as the page has it (env() read through a probe) ──
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;inset:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'
  document.body.append(probe)
  // (Read once and kept, #974: reading a computed style in a frame made the browser bring every pending style change
  // up to date there and then, 0.5 ms a frame on a ROG Ally. `env()` changes only with the window's size or turn.)
  const safe = keptRead(() => { const s = getComputedStyle(probe); return { top: parseFloat(s.paddingTop) || 0, right: parseFloat(s.paddingRight) || 0, bottom: parseFloat(s.paddingBottom) || 0, left: parseFloat(s.paddingLeft) || 0 } })
  const meets = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  /** How far a kit part's solid stands up and to the left of its face (half its --vx-face-z, SPEC), and the voxel drawn past it all round, CSS px. */
  // (Kept a second, and until the window changes, #974: the kit sets `--vx` and `--vx-face-z` when it builds a part,
  // which a frame reading them would otherwise wait on.)
  const solids = new WeakMap<HTMLElement, { lift: number; bleed: number; at: number }>()
  let solidsFrom = 0
  addEventListener('resize', () => { solidsFrom = performance.now() })
  const solidOf = (el: HTMLElement) => {
    const now = performance.now(), had = solids.get(el)
    if (had && had.at >= solidsFrom && now - had.at < 1000) return had
    const got = { lift: 0, bleed: 0, at: now }
    solids.set(el, got)
    if (!el.hasAttribute('data-vx-live')) return got
    const cv = el.querySelector<HTMLElement>(':scope > .vx-canvas')
    if (!cv || !cv.checkVisibility()) return got
    const cs = getComputedStyle(el), vx = parseFloat(cs.getPropertyValue('--vx')) || 4
    got.lift = (parseFloat(cs.getPropertyValue('--vx-face-z')) || 0) * 0.5 * vx; got.bleed = vx
    return got
  }

  // ── Kit adoption (the slim look holds in the first view and in play: what the kit built before this sheet came is built again) ──
  const pendingKit: ((k: Kit) => void)[] = []
  const kitDo = (fn: (k: Kit) => void) => { if (o.ui.kit) fn(o.ui.kit); else pendingKit.push(fn) }
  const flushKit = () => {
    const k = o.ui.kit
    if (!k || !pendingKit.length) return
    while (pendingKit.length) pendingKit.shift()!(k)
  }
  const adoptOne = (el: HTMLElement | null) => {
    if (!el) return
    kitDo((k) => { if (!el.hasAttribute('data-vx-live')) k.adopt(el) })
  }
  const refreshAll = (k: Kit) => {
    for (const el of document.querySelectorAll<HTMLElement>('#realm [data-vx-live], #first [data-vx-live]')) if (el.offsetWidth && el.offsetHeight) k.refresh?.(el)
    // (By touch the riding keys and the phone and radio keys are lenses, #1333: not voxel keys.)
    const keys = coarse.matches ? ['#lobby-tag', '[data-panel="wand-take"] button'] : ['#lobby-tag', '#ask-row .ask-voxel', '[data-panel="wand-take"] button', '[data-panel="living"] .vx-button', '[data-panel="summon"] .vx-button', '[data-panel="phone-trigger"] .vx-button', '[data-panel="radio-trigger"] .vx-button']
    for (const sel of keys) {
      for (const el of document.querySelectorAll<HTMLElement>(sel)) {
        if (!el.hasAttribute('data-vx-live')) k.adopt(el)
        else if (el.offsetWidth && el.offsetHeight) k.refresh?.(el)
      }
    }
  }

  // ── The cues beside the body ──
  const cues = document.createElement('div')
  cues.className = 'cues'
  cues.setAttribute('role', 'status')
  root.append(cues)
  const cue = (id: string) => {
    const el = document.createElement('p')
    el.className = 'vx-card cue'
    el.dataset.cue = id
    el.innerHTML = '<kbd class="vx-kbd"></kbd><span class="words"></span>'
    cues.append(el)
    return el
  }
  const chute = cue('chute'), fly = cue('fly'), land = cue('land')
  kitDo((k) => k.adopt(cues))
  const said = new Map<HTMLElement, string>()
  /** A cue: its key, or by touch (`icon`) the picture on the key to press with `key` as its name, and what it does. */
  const say = (el: HTMLElement, key: string, words: string, icon?: string) => {
    if (said.get(el) === key + words + (icon ?? '')) return
    said.set(el, key + words + (icon ?? ''))
    cueLayout.invalidate()
    const kbd = el.querySelector<HTMLElement>('.vx-kbd')!
    const kbdLbl = kbd.querySelector<HTMLElement>(':scope > .vx-label') ?? kbd
    if (icon) { kbdLbl.innerHTML = icon; kbd.setAttribute('aria-label', `${key} key`) }
    else { kbdLbl.textContent = key; kbd.removeAttribute('aria-label') }
    el.querySelector('.words')!.textContent = words
    if (o.ui.kit) {
      if (!el.hasAttribute('data-vx-live')) o.ui.kit.adopt(el)
      else { o.ui.kit.refresh?.(kbd); o.ui.kit.refresh?.(el) }
    }
  }

  // ── The stick that comes under the thumb (hollow stepped octagonal voxel gimbal + concave cap) ──
  const float = document.createElement('div')
  float.className = 'vx-recess float'
  float.setAttribute('aria-hidden', 'true')
  float.innerHTML =
    '<svg class="gimbal-ring" viewBox="0 0 100 100" aria-hidden="true">' +
      '<polygon class="gr-outer" points="31,6 69,6 94,31 94,69 69,94 31,94 6,69 6,31"/>' +
      '<polygon class="gr-bevel" points="31,6 69,6 94,31 94,69 69,94 31,94 6,69 6,31"/>' +
      '<rect class="gr-pip" x="48" y="3.5" width="4" height="5" rx="1"/>' +
      '<rect class="gr-pip" x="48" y="91.5" width="4" height="5" rx="1"/>' +
      '<rect class="gr-pip" x="3.5" y="48" width="5" height="4" rx="1"/>' +
      '<rect class="gr-pip" x="91.5" y="48" width="5" height="4" rx="1"/>' +
    '</svg>' +
    '<span class="vx-button cap" data-vx-stick-cap tabindex="-1"></span>'
  root.append(float)
  const cap = float.querySelector<HTMLElement>('.cap')!
  kitDo((k) => k.adopt(float))

  // ── The tool's key: on a desk (wheel) the held tool and its key; by touch, among the thumb's keys ──
  const initialWheelKey = actions.glyph('toolWheel', 'keyboard')
  const initialRewindKey = actions.glyph('rewind', 'keyboard')
  // (On a desk, the weapon pod (#1329): a machined housing, not a voxel key, so the kit does not build it.)
  const held = Object.assign(document.createElement('button'), {
    className: 'vx-machined sm held',
    type: 'button',
    innerHTML: '<span class="wp-read"><span class="wp-ammo"><b class="wp-mag"></b><span class="wp-res"></span></span><span class="name"></span></span><span class="ic"></span><i class="vx-bolt tl"></i><i class="vx-bolt tr"></i><i class="vx-bolt bl"></i><i class="vx-bolt br"></i>',
  })
  held.title = `${initialWheelKey} (hold) · Choose tool   ${initialWheelKey} (tap) · Swap back   ${initialRewindKey} · Rewind time`
  held.setAttribute('aria-haspopup', 'dialog')
  held.dataset.playKey = ''
  held.setAttribute('data-vx-surface', 'hardware')
  held.setAttribute('data-vx-gpu-ready', '')
  held.setAttribute('data-vx-depth', '1')
  for (const bolt of held.querySelectorAll('.vx-bolt')) bolt.setAttribute('aria-hidden', 'true')
  const wpMag = held.querySelector<HTMLElement>('.wp-mag')!, wpRes = held.querySelector<HTMLElement>('.wp-res')!
  // (Kept text nodes: written every shot, a replaced node would restyle other panels, #974.)
  const wpMagText = wpMag.appendChild(document.createTextNode('')), wpResText = wpRes.appendChild(document.createTextNode(''))
  root.append(held)
  const toolkey = Object.assign(document.createElement('button'), { className: 'vx-button toolkey', type: 'button', innerHTML: '<span class="ic"></span><span class="name"></span>' })
  root.querySelector('.act')?.append(toolkey)
  const timeStopPill = Object.assign(document.createElement('button'), {
    type: 'button',
    className: 'time-stop-pill',
    hidden: true,
    textContent: coarse.matches ? 'TIME STOPPED · Tap to resume' : `TIME STOPPED · ${initialRewindKey} to resume`,
  })
  timeStopPill.setAttribute('role', 'status')
  timeStopPill.setAttribute('aria-label', 'Resume time')
  timeStopPill.addEventListener('click', (e) => {
    e.stopPropagation()
    ;(globalThis as { engine?: { rewind?: { end?: () => void } } }).engine?.rewind?.end?.()
  })
  root.append(timeStopPill)

  // ── Shooter HUD (`ammo-vitals`), 4-pip dynamic crosshair (`#aim`), AWP 2-stage scope, & opt-in hitmarker ──
  const ammoPanel = document.createElement('div')
  ammoPanel.dataset.panel = 'ammo-vitals'
  ammoPanel.setAttribute('aria-live', 'off')
  ammoPanel.innerHTML =
    '<div class="av-head"><span class="av-name">RIFLE</span><span class="av-badge" hidden></span></div>' +
    '<div class="av-well"><span class="av-mag">∞</span><span class="av-res"></span><span class="av-state">READY</span></div>'
  root.append(ammoPanel)
  const avName = ammoPanel.querySelector<HTMLElement>('.av-name')!
  const avBadge = ammoPanel.querySelector<HTMLElement>('.av-badge')!
  const avMag = ammoPanel.querySelector<HTMLElement>('.av-mag')!
  const avRes = ammoPanel.querySelector<HTMLElement>('.av-res')!
  const avState = ammoPanel.querySelector<HTMLElement>('.av-state')!

  const RELOAD_RING_R = 14
  const RELOAD_RING_CIRCUMFERENCE = 2 * Math.PI * RELOAD_RING_R

  const crosshairEl = document.getElementById('aim')
  if (crosshairEl && !crosshairEl.querySelector('.pip')) {
    for (const dir of ['t', 'r', 'b', 'l'] as const) {
      const pip = document.createElement('i')
      pip.className = `pip ${dir}`
      crosshairEl.append(pip)
    }
  }
  let reloadRingEl = crosshairEl?.querySelector<SVGSVGElement>('.reload-ring') ?? null
  if (crosshairEl && !reloadRingEl) {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    svg.setAttribute('class', 'reload-ring')
    svg.setAttribute('viewBox', '0 0 36 36')
    svg.setAttribute('aria-hidden', 'true')
    const arc = document.createElementNS(ns, 'circle')
    arc.setAttribute('class', 'reload-arc')
    arc.setAttribute('cx', '18')
    arc.setAttribute('cy', '18')
    arc.setAttribute('r', String(RELOAD_RING_R))
    arc.setAttribute('fill', 'none')
    arc.setAttribute('stroke', 'currentColor')
    arc.setAttribute('stroke-width', '2.4')
    arc.setAttribute('stroke-linecap', 'round')
    arc.setAttribute('stroke-dasharray', `0.010 ${RELOAD_RING_CIRCUMFERENCE.toFixed(3)}`)
    svg.append(arc)
    crosshairEl.append(svg)
    reloadRingEl = svg
  }
  const reloadArcEl = reloadRingEl?.querySelector<SVGCircleElement>('.reload-arc') ?? null

  let scopeEl = document.querySelector<HTMLElement>('[data-panel="awp-scope"]')
  if (!scopeEl) {
    scopeEl = document.createElement('div')
    scopeEl.dataset.panel = 'awp-scope'
    scopeEl.setAttribute('aria-hidden', 'true')
    scopeEl.hidden = true
    // A clear center and tapered outer posts. Mirror the same fine graduations on both sides.
    const ticks = Array.from({ length: 9 }, (_, i) => {
      const x = 56 + i * 30, h = i % 4 === 0 ? 10 : 5
      return `M${x} -${h}v${2 * h} M-${x} -${h}v${2 * h}`
    }).join(' ')
    scopeEl.innerHTML = `
      <svg viewBox="-500 -500 1000 1000" fill="currentColor">
        <path d="M-500 -5H-340L-322 0L-340 5H-500Z M500 -5H340L322 0L340 5H500Z
                 M-4 -500V-315L0 -298L4 -315V-500Z M-4 500V315L0 298L4 315V500Z"/>
        <g fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M-340 0H-56 M56 0H340 M0 -315V-52 M0 52V315 M-12 -52H12 M-12 52H12 ${ticks}"/>
          <path stroke-width="1.1" stroke-opacity=".7" d="M-480 140H480 M-362 140Q-173 140 -70 418 M362 140Q173 140 70 418 M-179 224H179"/>
        </g>
        <circle r="3.1" stroke="#f5ebd6" stroke-opacity=".6" stroke-width=".8"/>
      </svg>
      <span class="scope-zoom">2.2×</span>`
    document.body.append(scopeEl)
  }
  const scopeZoomLbl = scopeEl.querySelector<HTMLElement>('.scope-zoom')!

  let hitmarkerEl = document.querySelector<HTMLElement>('[data-panel="hitmarker"]')
  if (!hitmarkerEl) {
    hitmarkerEl = document.createElement('div')
    hitmarkerEl.dataset.panel = 'hitmarker'
    hitmarkerEl.setAttribute('aria-hidden', 'true')
    hitmarkerEl.hidden = true
    hitmarkerEl.innerHTML = '<i class="tl"></i><i class="tr"></i><i class="bl"></i><i class="br"></i>'
    document.body.append(hitmarkerEl)
  }

  let hitmarkersEnabled = loadShooterPrefs().combatHitmarkers
  let hitHideTimer: ReturnType<typeof setTimeout> | null = null
  let hitFadeTimer: ReturnType<typeof setTimeout> | null = null
  let shooterTelemetry: ShooterTelemetry | null = null
  let currentHudMode: HudModeId = 'foot'
  let currentGapPx = 5
  let currentZoomStage: ZoomStage = 0
  let currentReloading = false
  let currentReloadProgress = 0

  const selectedToolName = (): string | null => {
    const idx = o.tool()
    return idx >= 0 ? (o.tools[idx] ?? null) : null
  }
  const isReticleArmed = (shooterActive = Boolean(shooterTelemetry?.active)): boolean =>
    hasAimReticle({
      shooterActive,
      hasWeapon: Boolean(o.me.weapon),
      wandHeld: Boolean(o.wand?.held),
      toolName: selectedToolName(),
    })

  /** Tells the wheel's hub the magazine of the tool in hand (set once the wheel is built, below). */
  let wheelAmmo: (text: string | null) => void = () => {}
  const syncShooterUi = (t: ShooterTelemetry | null) => {
    shooterTelemetry = t
    const active = Boolean(t?.active)
    const hasScope = Boolean(active && t?.hasScope)
    const zoomStage: ZoomStage = hasScope && t ? (t.zoomStage === 2 ? 2 : t.zoomStage === 1 ? 1 : 0) : 0
    currentZoomStage = zoomStage
    const scoped = active && hasScope && zoomStage > 0
    const ads = Boolean(active && (scoped || t?.ads || (t?.zoomFactor ?? 1) > 1.01))
    const hasMag = Boolean(active && t && t.magSize !== null && t.magSize !== undefined)
    const reloading = Boolean(active && t?.reloading)
    const rawProgress = t?.reloadProgress ?? 0
    const reloadProgress = reloading && Number.isFinite(rawProgress) ? Math.max(0, Math.min(1, rawProgress)) : 0
    currentReloading = reloading
    currentReloadProgress = reloadProgress
    const armed = isReticleArmed(active)
    html.classList.toggle('shooter-hud', active)
    html.classList.toggle('shooter-aim', active && Boolean(t?.raised) && !scoped)
    html.classList.toggle('aim-reloading', reloading)
    html.classList.toggle('scoped', scoped)
    html.classList.toggle('unarmed', !armed)

    const useBtn = root.querySelector<HTMLElement>('.act .use')
    const shootBtn = root.querySelector<HTMLElement>('.act .shoot')
    const reloadBtn = root.querySelector<HTMLElement>('.act .reload')
    const aimBtn = root.querySelector<HTMLElement>('.act .aim')
    if (useBtn) useBtn.hidden = active
    if (shootBtn) shootBtn.hidden = !active
    if (reloadBtn) {
      reloadBtn.hidden = !hasMag
      reloadBtn.classList.toggle('reloading', reloading)
      reloadBtn.classList.toggle('empty', hasMag && t?.mag === 0)
      reloadBtn.setAttribute('aria-pressed', String(reloading))
    }
    if (aimBtn) {
      aimBtn.hidden = !active
      aimBtn.setAttribute('aria-pressed', String(ads))
      const zf = t?.zoomFactor ?? scopeZoomFactor(zoomStage)
      const aimText = hasScope ? (scoped ? `${zf.toFixed(1)}×` : 'Scope') : 'Aim'
      const aimLbl = aimBtn.querySelector<HTMLElement>('.hud-lbl')
      if (aimLbl) {
        if (aimLbl.textContent !== aimText) aimLbl.textContent = aimText
      } else if (aimBtn.textContent !== aimText) {
        aimBtn.textContent = aimText
      }
      aimBtn.setAttribute('aria-label', hasScope ? (scoped ? `Scope zoom ${zf.toFixed(1)}×` : 'Cycle scope zoom') : (ads ? 'Exit aim zoom' : 'Aim closer'))
    }

    if (reloadArcEl) {
      const dash = reloading ? Math.max(0.01, reloadProgress * RELOAD_RING_CIRCUMFERENCE) : 0.01
      reloadArcEl.setAttribute('stroke-dasharray', `${dash.toFixed(3)} ${RELOAD_RING_CIRCUMFERENCE.toFixed(3)}`)
    }
    scopeEl!.hidden = !scoped
    if (scoped) {
      const zf = t?.zoomFactor ?? scopeZoomFactor(zoomStage)
      scopeZoomLbl.textContent = `${zf.toFixed(1)}×`
    }
    if (active && t) {
      const gapPx = spreadToCrosshairGapPx(t.spreadRad, t.fovDeg ?? 70, innerHeight || 720)
      currentGapPx = gapPx
      crosshairEl?.style.setProperty('--aim-gap', `${gapPx}px`)
      html.classList.toggle('aim-accurate', t.accurate)
      avName.textContent = t.weaponName.toUpperCase()
      if (t.mag !== null && t.mag !== undefined) {
        avMag.textContent = String(t.mag)
        avRes.textContent = t.reserve !== null && t.reserve !== undefined ? `/ ${Number.isFinite(t.reserve) ? t.reserve : '∞'}` : ''
        const lowCap = t.magSize ? Math.max(1, Math.floor(t.magSize * 0.25)) : 3
        ammoPanel.classList.toggle('low', t.mag <= lowCap)
      } else {
        avMag.textContent = '∞'
        avRes.textContent = ''
        ammoPanel.classList.remove('low')
      }
      ammoPanel.classList.toggle('reloading', Boolean(t.reloading))
      // (No accuracy word, #1329: the crosshair's gap already shows spread. A state shows only when it asks something.)
      const lowNow = t.mag !== null && t.mag !== undefined && t.mag <= (t.magSize ? Math.max(1, Math.floor(t.magSize * 0.25)) : 3)
      const stateWord = t.reloading ? 'RELOAD' : scoped ? `${scopeZoomFactor(zoomStage).toFixed(1)}×` : ads ? 'ADS' : lowNow ? 'LOW' : ''
      if (avState.textContent !== stateWord) avState.textContent = stateWord
      // The weapon pod's magazine (desk, wheel): the count over the reserve, which is unlimited.
      const magText = t.mag !== null && t.mag !== undefined ? String(t.mag) : '∞'
      const resText = t.mag !== null && t.mag !== undefined ? `/ ${t.reserve !== null && t.reserve !== undefined && Number.isFinite(t.reserve) ? t.reserve : '∞'}` : ''
      if (wpMagText.data !== magText) wpMagText.data = magText
      if (wpResText.data !== resText) wpResText.data = resText
      held.classList.add('ammo')
      held.classList.toggle('low', lowNow)
      held.classList.toggle('reloading', Boolean(t.reloading))
      wheelAmmo(t.mag !== null && t.mag !== undefined ? `${magText} ${resText}` : null)
      if (scoped) {
        avBadge.textContent = `S${zoomStage}`
        avBadge.hidden = false
      } else if (ads) {
        avBadge.textContent = 'ADS'
        avBadge.hidden = false
      } else {
        avBadge.hidden = true
      }
    } else {
      currentGapPx = 5
      html.classList.remove('aim-accurate')
      crosshairEl?.style.removeProperty('--aim-gap')
      held.classList.remove('ammo', 'low', 'reloading')
      wheelAmmo(null)
    }
    currentHudMode = activeHudMode({
      interior: html.classList.contains('in-interior'),
      garage: html.classList.contains('garage-work'),
      racing: html.classList.contains('racing'),
      driving: html.classList.contains('driving'),
      flying: !o.me.on && !o.vehicle?.(),
      building: !!o.wand?.held,
      shooter: active,
      multiplayer: Boolean(document.getElementById('lobby-tag')),
    }).id
    html.dataset.hudMode = currentHudMode
  }

  const flashHitmarker = (headshot = false) => {
    if (!hitmarkersEnabled || !hitmarkerEl) return
    if (hitHideTimer !== null) { clearTimeout(hitHideTimer); hitHideTimer = null }
    if (hitFadeTimer !== null) { clearTimeout(hitFadeTimer); hitFadeTimer = null }
    hitmarkerEl.hidden = false
    hitmarkerEl.dataset.kind = headshot ? 'headshot' : 'hit'
    hitmarkerEl.classList.remove('on')
    void hitmarkerEl.offsetWidth
    hitmarkerEl.classList.add('on')
    const reduce = reducedMotion.matches || html.dataset.vxMotion === 'reduce'
    hitFadeTimer = setTimeout(() => {
      hitFadeTimer = null
      hitmarkerEl?.classList.remove('on')
      hitHideTimer = setTimeout(() => {
        hitHideTimer = null
        if (hitmarkerEl) hitmarkerEl.hidden = true
      }, reduce ? 16 : 150)
    }, reduce ? 80 : 45)
  }
  adoptOne(toolkey)
  let experimentalEnabled = o.experimental ?? loadExperimentalTools()
  const activeToolIndices = () => o.tools.map((_, i) => i).filter((i) => experimentalEnabled || !EXPERIMENTAL_TOOLS.has(o.tools[i]))
  const next = (step: number) => {
    const avail = activeToolIndices()
    if (!avail.length) return
    const pos = avail.indexOf(o.tool())
    const nextPos = pos < 0 ? 0 : (((pos + step) % avail.length) + avail.length) % avail.length
    o.pickTool(avail[nextPos])
  }
  // What the wheel chooses from: the tools, and the wand after them (with the wheel it is a tool as they are: Q still
  // takes it up and puts it away). Held, it is what is chosen; any other choice puts it away.
  const WAND = o.wand && mode === 'wheel' ? o.tools.length : -1
  const choices = WAND < 0 ? [...o.tools] : [...o.tools, 'Wand']
  const current = () => (WAND >= 0 && o.wand!.held ? WAND : o.tool())
  const take = (i: number) => { if (WAND >= 0 && i === WAND) { o.wand!.held = true; return } if (o.wand && WAND >= 0) o.wand.held = false; o.pickTool(i) }
  const name = (i: number) => choices[i] ?? ''

  // ── Sleek SVG icon decoration for touch action keys (.use, .up, .down, .walks) ──
  const styledKeys = new WeakSet<HTMLElement>()
  const decorateAction = (el: HTMLElement | null, svg: string, fallback: string) => {
    // (The quick tuner's radio key keeps the markup living.ts gave it: its waveform shows the radio's state, #1383.)
    if (!el || styledKeys.has(el) || el.hasAttribute('data-radio-waveform')) return
    styledKeys.add(el)
    const host = el.querySelector<HTMLElement>(':scope > .vx-label') ?? el
    const label = host.textContent?.trim() || fallback
    const canvas = el.querySelector(':scope > .vx-canvas'), lens = el.querySelector(':scope > .hud-lens')
    host.innerHTML = `${svg}<span class="hud-lbl"></span>`
    host.querySelector('.hud-lbl')!.textContent = label
    if (canvas && host === el) el.prepend(canvas)
    if (lens && host === el) el.prepend(lens)
  }

  // ── Touch lenses (#1333) ──
  // Each touch key gets its octagonal lens as its first child (the CSS above paints it), the gear its picture and Radio
  // its waveform. By touch these keys are not taken up by the voxel kit: the lens is their face. (drive-touch.ts builds
  // its keys with their lens; a key that loses it, as when its picture is put in, gets it back on the next pass.)
  const LENS_KEYS = '#realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), #realm .fold, [data-panel="phone-trigger"] .vx-button, [data-panel="radio-trigger"]:not(.podium-radio) .vx-button, html.driving [data-panel="living"] .vx-button'
  // (The kit's wrapLabel, where it does take a key up, moves its lens and gear into .vx-label: they are looked for among
  // all descendants, or each pass puts another beside the one inside.)
  const lensUp = () => {
    for (const el of document.querySelectorAll<HTMLElement>(LENS_KEYS)) {
      if (el.classList.contains('fold')) {
        const [gear, ...extra] = el.querySelectorAll('.ic-gear')
        for (const x of extra) x.remove()
        if (!gear) el.insertAdjacentHTML('beforeend', GEAR_SVG)
      }
      if (el.classList.contains('rt-trig') && !el.querySelector('.rt-wave')) el.insertAdjacentHTML('beforeend', RADIO_WAVE)
      let [lens, ...extra] = el.querySelectorAll('.hud-lens')
      for (const x of extra) x.remove()
      if (!lens) {
        lens = document.createElement('span')
        lens.className = 'hud-lens'
        lens.setAttribute('aria-hidden', 'true')
      }
      if (!lens.hasAttribute('data-vx-gpu-ready')) {
        lens.setAttribute('data-vx-surface', 'hardware')
        lens.setAttribute('data-vx-hw', 'touch-glass')
        lens.setAttribute('data-vx-gpu-ready', '')
        if (el.classList.contains('shoot')) {
          lens.setAttribute('data-vx-kind', 'main')
          lens.setAttribute('data-vx-color', '#ff4726')
        }
      }
      if (el.firstElementChild !== lens) el.prepend(lens)
    }
  }
  // Landing has a settings key before the first on-foot frame.
  if (coarse.matches) lensUp()
  let lensAt = -1e9
  // A key under a thumb is marked `.hud-down` while the thumb stays, so its lens sinks and blooms: the keys' own handlers
  // take the pointer (preventDefault on pointerdown), so :active never comes by touch, and the kit, which drew the press
  // before, no longer takes these keys up. Listened for in the capture phase, ahead of those handlers.
  const thumbKeys = new Map<number, HTMLElement>()
  const letGo = (id: number) => {
    const key = thumbKeys.get(id)
    if (!key) return
    thumbKeys.delete(id)
    if (![...thumbKeys.values()].includes(key)) key.classList.remove('hud-down')
  }
  if (typeof document === 'object') {
    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return
      const key = (e.target as Element | null)?.closest?.<HTMLElement>(LENS_KEYS)
      if (!key) return
      thumbKeys.set(e.pointerId, key)
      key.classList.add('hud-down')
    }, true)
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) document.addEventListener(type, (e) => letGo(e.pointerId), true)
    addEventListener('blur', () => { for (const id of [...thumbKeys.keys()]) letGo(id) })
  }

  // ── The wand's key (non-wheel modes) ──
  let wandKey: HTMLButtonElement | null = null
  const wandKeyed = () => {
    const el = wandKey ?? document.querySelector<HTMLButtonElement>('[data-panel="wand-take"] button')
    if (!el) return
    if (!wandKey) {
      wandKey = el
      el.classList.add('vx-button')
      el.querySelector('i')?.replaceWith(Object.assign(document.createElement('kbd'), { className: 'vx-kbd', textContent: actions.glyph('wand', 'keyboard') }))
      adoptOne(el)
    }
    const kbd = el.querySelector<HTMLElement>('.vx-kbd')
    const wandGlyph = actions.glyph('wand', 'keyboard')
    if (kbd) {
      const lbl = kbd.querySelector<HTMLElement>(':scope > .vx-label') ?? kbd
      if (lbl.textContent !== wandGlyph) { lbl.textContent = wandGlyph; o.ui.kit?.refresh?.(kbd) }
    }
    const on = String(el.classList.contains('on'))
    if (el.getAttribute('aria-pressed') !== on) el.setAttribute('aria-pressed', on)
  }

  // ── The wheel: eight slots over the middle of the picture (radial.ts, #1330) ──
  // Opened by Tab held (or a click on the weapon pod, or by touch the tool's key). A tap leaves it open until a slot is
  // clicked (or Escape, or Tab again); held, letting go picks the slot pointed at, and a click while held picks too. A
  // direction points: the mouse's own on a desk (or, while the picture holds the pointer, how far it has moved since the
  // wheel came, shown by a dot), and by touch the finger's over the disc. The slots are fixed (`WEAPON_SLOTS`): where a
  // tool is never follows the realm's order, an empty slot stays a dark socket, and Fists holsters. Each slot shows the
  // tool it is on (`pickIn`); Q / E, the mouse's wheel, a pad's d-pad or the hub's arrows go through its tools in place.
  const showName = (t: number) => t === -1 ? 'Unarmed' : name(t)
  const layout = () => {
    const groups = slotGroups(choices, (i) => experimentalEnabled || !EXPERIMENTAL_TOOLS.has(choices[i]))
    const pickIn = groups.map((g) => g[0] ?? NONE)
    const pie = radial(groups.map((g) => (g.length ? showName(g[0]) : '')), 'Choose a weapon', {
      tags: WEAPON_SLOTS,
      // (The hub's arrows: the marked slot's tools, or with none marked the slot of the tool in hand.)
      onCycle: (by) => { if (at < 0) { const m = entryOf(current()); if (m >= 0) point(m) } cycle(by) },
    })
    pie.el.classList.add('wheel')
    root.append(pie.el)
    return { pie, groups, pickIn }
  }
  // (The layout had carries `had`, so a check finds its slots.)
  let L = layout(), pie = L.pie, wheel = pie.el, slots = pie.slots
  wheel.classList.add('had')
  const count = () => L.groups.length
  /** The slot a tool is in (Fists for -1, holstered). */
  const entryOf = (tool: number) => L.groups.findIndex((g) => g.includes(tool))
  // The quick swap's tools (a right click on a wedge pins what it shows), kept by name in this browser.
  const PINS = 'vw.toolPins.v1'
  const pins = new Set<number>()
  try { for (const nm of JSON.parse(save.prefs.getItem(PINS) ?? '[]') as string[]) { const i = choices.indexOf(nm); if (i >= 0) pins.add(i) } } catch { /* nothing kept */ }
  /** The magazine of the tool in hand, as the hub shows it (`20 / ∞`), or null where the game does not know one. */
  let handAmmo: string | null = null
  const paint = (e: number) => {
    const g = L.groups[e], t = L.pickIn[e], k = g.indexOf(t)
    L.pie.empty(e, g.length === 0)
    if (!g.length) return
    L.pie.set(e, showName(t), g.length > 1 ? `${k + 1}/${g.length}` : undefined)
    L.pie.pinned(e, pins.has(t))
    L.pie.ammo(e, t === current() ? handAmmo : null)
  }
  L.groups.forEach((_, e) => paint(e))
  wheelAmmo = (text) => {
    if (text === handAmmo) return
    handAmmo = text
    const e = entryOf(current())
    if (e >= 0) L.pie.ammo(e, L.pickIn[e] === current() ? handAmmo : null)
  }
  const pin = (e: number) => {
    const t = L.pickIn[e]
    if (t < 0) return
    if (!pins.delete(t)) pins.add(t)
    try { save.prefs.setItem(PINS, JSON.stringify([...pins].map(name))) } catch { /* not kept */ }
    L.groups.forEach((_, i) => paint(i))
  }
  /** Goes through the tools of the wedge marked, in place: what letting go then takes. */
  const cycle = (by: number) => {
    if (at < 0) return
    const g = L.groups[at]
    if (g.length < 2) return
    L.pickIn[at] = g[(g.indexOf(L.pickIn[at]) + by + g.length) % g.length]
    paint(at)
  }
  // The tools held, newest first, for restoring when unholstering.
  const recent: number[] = []
  let lastEquipped = current() >= 0 ? current() : 0
  const toggleHolster = () => {
    const cur = current()
    if (cur >= 0) {
      lastEquipped = cur
      take(-1)
      return
    }
    const ok = (i: number) => i >= 0 && (i === WAND || experimentalEnabled || !EXPERIMENTAL_TOOLS.has(choices[i]))
    const to = ok(lastEquipped) ? lastEquipped : (recent.find(ok) ?? activeToolIndices()[0] ?? 0)
    take(to)
  }
  let open = false, at = -1, aim: [number, number] = [0, 0], leave: (() => void) | null = null, byHold = false, byKeys = false
  /** Where the mouse was when the wheel came (a cursor at rest where the pie appears is no choice), CSS px, and whether it has moved since. */
  let from: [number, number] | null = null, moved = false
  /** How far the mouse may go from the middle while the picture holds it, radians of turn; inside the ring's share of it nothing is marked. */
  const REACH = 0.12, DEAD = REACH * 0.36
  /** The head turned while the wheel is open points instead (input.ts `move`, and what is left of `turn()` each frame). */
  const aimBy = (r: number, u: number) => {
    // (A pad's right stick points too, locked or not, by touch or not: a pad alone has no mouse to point with. #382)
    if (!((!coarse.matches && o.input.locked) || o.input.device === 'pad') || (r === 0 && u === 0)) return
    aim = [aim[0] + r, aim[1] - u]
    const far = Math.hypot(aim[0], aim[1])
    if (far > REACH) aim = [(aim[0] * REACH) / far, (aim[1] * REACH) / far]
    if (far > DEAD * 0.4) { pie.dot([(aim[0] / REACH) * 0.94, (aim[1] / REACH) * 0.94]); const i = pie.towards(aim[0], aim[1], DEAD); if (i !== at) point(i) }
  }
  const point = (i: number) => { at = i; pie.mark(i); if (i >= 0 && wheel.contains(document.activeElement)) slots[i].focus() }
  /** The next slot round (by is 1 or -1), past empty ones. */
  const step = (by: number) => {
    const n = count()
    let i = at < 0 ? Math.max(0, entryOf(current())) : at
    for (let k = 0; k < n; k++) { i = ((i + by) % n + n) % n; if (L.groups[i].length) break }
    point(i)
  }
  /** Takes a slot's tool without opening the wheel (1 to 8): the one it shows, or, with one of its tools in hand already, its next. */
  const takeSlot = (e: number) => {
    const g = L.groups[e]
    if (!g?.length) return
    const now = current(), k = g.indexOf(now)
    const t = k >= 0 && g.length > 1 ? g[(k + 1) % g.length] : k >= 0 ? now : L.pickIn[e]
    L.pickIn[e] = t
    paint(e)
    if (t !== now) take(t)
  }
  const choose = (on: boolean, pick = false) => {
    if (on === open) return
    // (By touch the sky's panel open hides the tool's key: no wheel until it is folded.)
    if (on && coarse.matches && root.classList.contains('open')) return
    if (on && quickOpen) setQuickMenu(false)
    if (!on) {
      if (pick && at >= 0 && L.groups[at].length && L.pickIn[at] !== NONE) take(L.pickIn[at])
      // (The focus was on a tool of the wheel, which is now hidden: it goes back to the key that opened it.)
      const focused = wheel.contains(document.activeElement)
      open = false; pie.show(false); at = -1; root.classList.remove('choosing'); html.classList.remove('choosing'); leave?.(); leave = null; held.setAttribute('aria-expanded', 'false')
      // (Back to the key that opened it when the keyboard did; else the keys go back to the world, as realm-ui's do.)
      if (focused && byKeys) held.focus()
      else if (focused) (document.activeElement as HTMLElement).blur()
      byKeys = false
      return
    }
    // (What is in hand shows on its slot, with its magazine in the hub.)
    const mine = entryOf(current())
    if (mine >= 0) L.pickIn[mine] = current()
    L.groups.forEach((_, e) => paint(e))
    open = true; aim = [0, 0]; from = null; moved = false; at = -1
    pie.held(mine); pie.mark(-1); pie.dot(null); pie.show(true); root.classList.add('choosing'); html.classList.add('choosing'); held.setAttribute('aria-expanded', 'true')
    // (One crisp mechanical click as it opens, #1330: the kit's recorded switch at a light cap's mass, silent unless the
    // player's click sounds are on.)
    kitCue('detent')
    // While it is open the keys and the mouse are its own: the body stands, and the mouse points at a tool.
    leave = o.input.push({
      // Every key is its own while it is open (`every`: Enter, B, Q and the rest mean nothing else meanwhile), and a key
      // held down that repeats is not pressed again: holding E to aim must not pick on its first repeat.
      name: 'choosing', solid: true, every: true,
      key: (code, e) => handleWheelKey(code, e, {
        byHold,
        isPad: o.input.device === 'pad',
        count: count(),
        hasSlot: (slot) => Boolean(L.groups[slot]?.length),
        ensureMarked: () => { if (at < 0) { const m = entryOf(current()); if (m >= 0) point(m) } },
        point,
        step,
        cycle,
        close: (pick = false) => choose(false, pick),
      }),
      // A click while the picture holds the pointer: the wedge pointed at. On none, the wheel stays (it is put away by a choice, Escape or Tab let go).
      use() { if (at >= 0) choose(false, true); return true },
      // A right click pins (or unpins) what the wedge pointed at shows, for the quick swap.
      rightClick() { if (at >= 0) pin(at); return true },
      // The head is not turned while it is open: what turned it points at a wedge (the walk that reads `turn()` each frame
      // would take a pad's stick before the wheel saw it).
      move(dx, dy) { aimBy(dx, dy); return true },
      // The mouse's wheel goes through the marked wedge's tools; with none marked, round the wedges.
      wheel(dy) { if (at >= 0 && L.groups[at].length > 1) cycle(dy > 0 ? 1 : -1); else step(dy > 0 ? 1 : -1); return true },
    })
  }
  // The mouse, free (no pointer lock): its direction from the middle marks, once it has moved from where it was when the wheel came.
  addEventListener('pointermove', (e) => {
    if (!open || e.pointerType === 'touch' || document.pointerLockElement) return
    if (!from) { from = [e.clientX, e.clientY]; return }
    if (!moved && Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 4) return
    moved = true
    const i = pie.at(e.clientX, e.clientY)
    if (i !== at) point(i)
  })
  // A click or a tap on a wedge picks it where it was pressed: a tap on the tool's key opens the wheel, and the click of
  // that tap is no choice. (A click from the keys has no press, detail 0: the focused slot's own, below.)
  // By touch, handle wedge selection directly on pointerdown -> pointerup so picking works while the other thumb is running.
  let pressed = -1
  let touchPick: number | null = null
  let discSkipClickUntil = 0
  const bindLayout = (l: typeof L) => {
    const disc = l.pie.el.querySelector<HTMLElement>('.pie')!
    // (The free mouse's right click on a wedge pins it, as the held pointer's does.)
    disc.addEventListener('contextmenu', (e) => { e.preventDefault(); if (!open) return; const i = pie.at(e.clientX, e.clientY, true); if (i >= 0) { point(i); pin(i) } })
    disc.addEventListener('pointerdown', (e) => {
      // (The hub's arrows are buttons of their own: their tap is theirs, not a slot's.)
      if ((e.target as Element | null)?.closest?.('.hub-arrow')) { pressed = -1; return }
      pressed = pie.at(e.clientX, e.clientY, true)
      if (e.pointerType === 'touch') {
        e.preventDefault()
        e.stopPropagation()
        touchPick = e.pointerId
        try { disc.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
        if (pressed >= 0) point(pressed)
      }
    })
    disc.addEventListener('pointermove', (e) => {
      if (touchPick === null || e.pointerId !== touchPick) return
      const i = pie.at(e.clientX, e.clientY, true)
      if (i !== at) point(i)
    })
    disc.addEventListener('pointerup', (e) => {
      if (touchPick === null || e.pointerId !== touchPick) return
      e.preventDefault()
      e.stopPropagation()
      touchPick = null
      const i = pie.at(e.clientX, e.clientY, true)
      pressed = -1
      discSkipClickUntil = performance.now() + 400
      if (i >= 0) { dismissedAt = performance.now(); point(i); choose(false, true) }
    })
    for (const ev of ['pointercancel', 'lostpointercapture'] as const) {
      disc.addEventListener(ev, (e) => {
        if (touchPick !== null && e.pointerId === touchPick) { touchPick = null; pressed = -1 }
      })
    }
    disc.addEventListener('click', (e) => {
      if (e.detail === 0) return
      if (performance.now() < discSkipClickUntil) { discSkipClickUntil = 0; e.preventDefault(); return }
      const i = pie.at(e.clientX, e.clientY, true), was = pressed
      pressed = -1
      if (i >= 0 && i === was) { point(i); choose(false, true) }
    })
    l.pie.slots.forEach((s, i) => s.addEventListener('click', (e) => { if (e.detail === 0 && l === L) { point(i); choose(false, true) } }))
  }
  bindLayout(L)
  const setExperimental = (enabled: boolean) => {
    const nextEnabled = Boolean(enabled)
    if (nextEnabled === experimentalEnabled) return
    if (open) choose(false)
    experimentalEnabled = nextEnabled
    if (!experimentalEnabled && EXPERIMENTAL_TOOLS.has(name(current()))) {
      const firstSafe = activeToolIndices()[0] ?? 0
      take(firstSafe)
    }
    L.pie.el.remove()
    L = layout()
    pie = L.pie
    wheel = pie.el
    slots = pie.slots
    wheel.classList.add('had')
    L.groups.forEach((_, e) => paint(e))
    bindLayout(L)
  }
  // By touch, a tap away from the disc (not a thumb that steers: a short touch that stays where it was) puts it away as it was.
  const taps = new Map<number, { x: number; y: number; t: number }>()
  let dismissedAt = 0
  addEventListener('pointerdown', (e) => { dismissedAt = 0; if (open && e.pointerType === 'touch' && !wheel.querySelector('.pie')!.contains(e.target as Node) && !toolkey.contains(e.target as Node)) taps.set(e.pointerId, { x: e.clientX, y: e.clientY, t: performance.now() }) }, true)
  addEventListener('pointerup', (e) => { const t = taps.get(e.pointerId); taps.delete(e.pointerId); if (open && t && performance.now() - t.t < 350 && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 12) { dismissedAt = performance.now(); choose(false) } }, true)
  addEventListener('click', (e) => { if (performance.now() - dismissedAt < 350) { dismissedAt = 0; e.preventDefault(); e.stopImmediatePropagation() } }, true)
  addEventListener('pointercancel', (e) => taps.delete(e.pointerId), true)
  // toolWheel let go: before the pie came, a tap, which toggles holster; after, what is pointed at is the choice, and nothing pointed
  // at puts it away as it was.
  let tabTimer = 0
  addEventListener('keyup', (e) => {
    if (!actions.matches('toolWheel', e.code)) return
    if (tabTimer) { clearTimeout(tabTimer); tabTimer = 0; toggleHolster(); return }
    if (!open || !byHold) return
    if (at >= 0) choose(false, true)
    else choose(false)
  })
  // (A window left never hears toolWheel come up: the wheel goes as it was, however it was opened, and with it the slow
  // motion, #1330. A hidden page too.)
  addEventListener('blur', () => { if (tabTimer) { clearTimeout(tabTimer); tabTimer = 0 } if (open) choose(false) })
  document.addEventListener('visibilitychange', () => { if (document.hidden && open) choose(false) })

  // ── GTA-style Quick World / Sandbox Menu (KeyK / D-pad ->): hidden at rest, slim top-left hardware plate when open ──
  let quickActions: QuickMenuActions = o.quickActions ? { ...o.quickActions } : {}
  let quickOpen = false
  let quickPrevFocus: HTMLElement | null = null
  let leaveQuick: (() => void) | null = null
  let leaveQuickModal: (() => void) | null = null
  let quickHold: { hands: Hands; offer: Offer; timer?: ReturnType<typeof setTimeout>; unbindPointer?: () => void } | null = null
  let lastQuickOffersSig = ''
  let lastQuickWorldSig = ''

  type GlobalEngineQuick = {
    hands?: Hands
    summonCar?: () => unknown
    realmControls?: {
      sky?: { weather: string; set(w: string): void; hour: number | null; glide(h: number): void }
      fold?(on: boolean): void
    }
    phone?: { toggle?(): void }
    rewind?: { state?: string; end?: () => void }
  }
  const getGlobalEngine = (): GlobalEngineQuick | undefined => (globalThis as { engine?: GlobalEngineQuick }).engine
  const resolveHands = (): Hands | null => o.hands ?? getGlobalEngine()?.hands ?? null

  const quickEl = document.createElement('section')
  quickEl.className = 'vx-deck quick-menu'
  quickEl.setAttribute('role', 'dialog')
  quickEl.setAttribute('aria-modal', 'true')
  quickEl.setAttribute('aria-label', 'Quick menu')
  quickEl.hidden = true
  quickEl.innerHTML =
    '<div class="qm-plate">' +
      '<div class="qm-hdr">' +
        '<div class="qm-title"><strong>Quick Menu</strong><span class="qm-bind-pill"></span></div>' +
        '<button class="vx-hw-key qm-close" type="button" aria-label="Close quick menu" title="Close (Esc)">&times;</button>' +
      '</div>' +
      '<div class="qm-body">' +
        '<div class="qm-sec">' +
          '<div class="qm-sec-hdr"><span>Sandbox &amp; Rules</span><span class="qm-count"></span></div>' +
          '<div class="qm-offers"></div>' +
        '</div>' +
        '<div class="qm-sec">' +
          '<div class="qm-sec-hdr"><span>World &amp; Vehicle</span><output class="qm-clock" aria-live="off"></output></div>' +
          '<div class="qm-world-grid">' +
            '<button class="vx-hw-key qm-btn qm-summon" type="button"><span class="qm-btn-main"><span class="qm-lbl">Summon car</span></span><span class="qm-tag qm-summon-kbd"></span></button>' +
            '<button class="vx-hw-key qm-btn qm-repair" type="button" hidden><span class="qm-btn-main"><span class="qm-lbl">Repair car</span></span><span class="qm-tag qm-repair-kbd"></span></button>' +
            '<button class="vx-hw-key qm-btn qm-rain" type="button" aria-pressed="false"><span class="qm-btn-main"><span class="qm-lbl">Rain</span></span><span class="qm-tag qm-rain-state">Off</span></button>' +
            '<div class="qm-row-2">' +
              '<button class="vx-hw-key qm-btn qm-hour-back" type="button"><span class="qm-btn-main"><span class="qm-lbl">Time -30m</span></span></button>' +
              '<button class="vx-hw-key qm-btn qm-hour-fwd" type="button"><span class="qm-btn-main"><span class="qm-lbl">Time +30m</span></span></button>' +
            '</div>' +
            '<div class="qm-row-2">' +
              '<button class="vx-hw-key qm-btn qm-phone" type="button"><span class="qm-btn-main"><span class="qm-lbl">Phone</span></span><span class="qm-tag qm-phone-kbd"></span></button>' +
              '<button class="vx-hw-key qm-btn qm-settings" type="button"><span class="qm-btn-main"><span class="qm-lbl">Settings</span></span><span class="qm-tag qm-settings-kbd"></span></button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="qm-foot"><span class="qm-hint"></span></div>' +
    '</div>'
  root.append(quickEl)

  const qmBindPill = quickEl.querySelector<HTMLElement>('.qm-bind-pill')!
  const qmCloseBtn = quickEl.querySelector<HTMLButtonElement>('.qm-close')!
  const qmCount = quickEl.querySelector<HTMLElement>('.qm-count')!
  const qmOffersHost = quickEl.querySelector<HTMLElement>('.qm-offers')!
  const qmClockOut = quickEl.querySelector<HTMLOutputElement>('.qm-clock')!
  const qmSummonBtn = quickEl.querySelector<HTMLButtonElement>('.qm-summon')!
  const qmSummonKbd = quickEl.querySelector<HTMLElement>('.qm-summon-kbd')!
  const qmRepairBtn = quickEl.querySelector<HTMLButtonElement>('.qm-repair')!
  const qmRepairKbd = quickEl.querySelector<HTMLElement>('.qm-repair-kbd')!
  const qmRainBtn = quickEl.querySelector<HTMLButtonElement>('.qm-rain')!
  const qmRainState = quickEl.querySelector<HTMLElement>('.qm-rain-state')!
  const qmHourBackBtn = quickEl.querySelector<HTMLButtonElement>('.qm-hour-back')!
  const qmHourFwdBtn = quickEl.querySelector<HTMLButtonElement>('.qm-hour-fwd')!
  const qmPhoneBtn = quickEl.querySelector<HTMLButtonElement>('.qm-phone')!
  const qmPhoneKbd = quickEl.querySelector<HTMLElement>('.qm-phone-kbd')!
  const qmSettingsBtn = quickEl.querySelector<HTMLButtonElement>('.qm-settings')!
  const qmSettingsKbd = quickEl.querySelector<HTMLElement>('.qm-settings-kbd')!
  const qmHint = quickEl.querySelector<HTMLElement>('.qm-hint')!

  const QUICK_FOCUSABLE = 'button:not(:disabled), [tabindex]:not([tabindex="-1"])'
  const quickFocusables = (): HTMLElement[] =>
    [...quickEl.querySelectorAll<HTMLElement>(QUICK_FOCUSABLE)].filter((el) => !el.closest('[hidden]') && el.getClientRects().length > 0)

  const endQuickHold = () => {
    if (!quickHold) return
    const heldOffer = quickHold
    quickHold = null
    if (heldOffer.timer !== undefined) clearTimeout(heldOffer.timer)
    heldOffer.unbindPointer?.()
    for (const el of qmOffersHost.querySelectorAll<HTMLElement>('.qm-offer[aria-pressed="true"]')) {
      el.removeAttribute('aria-pressed')
    }
    heldOffer.hands.do(heldOffer.offer, 'up')
  }

  const formatQuickHour = (h: number | null | undefined): string => {
    if (h === null || h === undefined || !Number.isFinite(h)) return '--:--'
    const mins = Math.round((((h % 24) + 24) % 24) * 60) % 1440
    return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`
  }

  const offerGlyph = (offer: Offer & { code?: string }): string => {
    const dyn = actions.dynamicCodeOf(`offer:${offer.rule}/${offer.id}`)
    const code = dyn || offer.code || ''
    return code ? formatKeyCode(code) : '—'
  }

  const renderQuickOffers = (force = false) => {
    const h = resolveHands()
    const offered = h?.offered ?? []
    const sig = offered.map((of) => `${of.rule}/${of.id}\0${of.word}\0${of.hold ? 1 : 0}\0${offerGlyph(of)}`).join('\n')
    if (!force && sig === lastQuickOffersSig) return
    lastQuickOffersSig = sig
    qmCount.textContent = offered.length ? String(offered.length) : '0'

    const activeEl = document.activeElement
    const focusedOffer = activeEl instanceof HTMLElement && qmOffersHost.contains(activeEl)
      ? activeEl.dataset.qmOffer ?? null
      : null

    if (!offered.length) {
      const empty = document.createElement('p')
      empty.className = 'qm-empty'
      empty.textContent = 'No active rule offers right now.'
      qmOffersHost.replaceChildren(empty)
      if (focusedOffer) {
        const items = quickFocusables()
        ;(items.find((el) => el !== qmCloseBtn) ?? items[0])?.focus()
      }
      return
    }

    const buttons = offered.map((offer) => {
      const id = `${offer.rule}/${offer.id}`
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'vx-hw-key qm-btn qm-offer'
      b.dataset.qmOffer = id
      const main = document.createElement('span')
      main.className = 'qm-btn-main'
      const kbd = document.createElement('kbd')
      kbd.className = 'qm-kbd'
      kbd.textContent = offerGlyph(offer)
      const lbl = document.createElement('span')
      lbl.className = 'qm-lbl'
      lbl.textContent = offer.word
      main.append(kbd, lbl)
      const tag = document.createElement('span')
      tag.className = 'qm-tag'
      tag.textContent = offer.hold ? 'Hold' : 'Tap'
      b.append(main, tag)
      if (offer.hold) {
        if (quickHold?.offer.rule === offer.rule && quickHold?.offer.id === offer.id) {
          b.setAttribute('aria-pressed', 'true')
        }
        b.addEventListener('pointerdown', (e) => {
          if (e.button !== 0 && e.pointerType === 'mouse') return
          e.preventDefault()
          try { b.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
          endQuickHold()
          const cur = resolveHands()
          if (!cur) return
          const pointerId = e.pointerId
          const onWinPointerEnd = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return
            if (quickHold?.offer === offer && quickHold.timer === undefined) endQuickHold()
          }
          addEventListener('pointerup', onWinPointerEnd, true)
          addEventListener('pointercancel', onWinPointerEnd, true)
          const unbindPointer = () => {
            removeEventListener('pointerup', onWinPointerEnd, true)
            removeEventListener('pointercancel', onWinPointerEnd, true)
          }
          quickHold = { hands: cur, offer, unbindPointer }
          b.setAttribute('aria-pressed', 'true')
          cur.do(offer, 'down')
        })
        for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
          b.addEventListener(ev, () => {
            if (ev === 'lostpointercapture' && !b.isConnected) return
            b.removeAttribute('aria-pressed')
            if (quickHold?.offer === offer && quickHold.timer === undefined) endQuickHold()
          })
        }
        // Keyboard / gamepad A (`detail === 0`) tap route for held offers so nothing sticks down.
        b.addEventListener('click', (e) => {
          if (e.detail !== 0) return
          const cur = resolveHands()
          if (!cur) return
          endQuickHold()
          cur.do(offer, 'down')
          b.setAttribute('aria-pressed', 'true')
          const hold: NonNullable<typeof quickHold> = { hands: cur, offer }
          hold.timer = setTimeout(() => {
            if (quickHold === hold) endQuickHold()
          }, 160)
          quickHold = hold
        })
      } else {
        b.addEventListener('click', () => {
          resolveHands()?.do(offer)
        })
      }
      return b
    })
    qmOffersHost.replaceChildren(...buttons)
    if (focusedOffer) {
      const restoreBtn = buttons.find((b) => b.dataset.qmOffer === focusedOffer) ?? buttons[0]
      restoreBtn?.focus()
    }
  }

  const syncQuickWorld = (force = false) => {
    const dev = o.input.device === 'pad' ? 'pad' : coarse.matches ? 'touch' : 'keyboard'
    const eng = getGlobalEngine()
    const sky = eng?.realmControls?.sky
    const raining = sky?.weather === 'rain'
    const clockText = formatQuickHour(sky?.hour)
    const bindPill = actions.glyph('quickMenu', dev)
    const summonGlyph = actions.glyph('grab', 'keyboard')
    const canSummon = quickActions.canSummonCar ? quickActions.canSummonCar() : true
    const canRepair = Boolean(quickActions.repairCar && (quickActions.canRepairCar ? quickActions.canRepairCar() : true))
    const repairGlyph = actions.glyph('vehicleAction', dev)
    const phoneGlyph = actions.glyph('phone', dev)
    const settingsGlyph = actions.glyph('settings', dev)
    const hintText = dev === 'pad'
      ? 'D-pad Navigate · A Select · B Close'
      : dev === 'touch'
        ? 'Tap action · × Close'
        : '↑↓ Navigate · ↵ Select · Esc Close'
    const sig = `${dev}|${raining ? 1 : 0}|${clockText}|${bindPill}|${summonGlyph}|${canSummon ? 1 : 0}|${canRepair ? 1 : 0}|${repairGlyph}|${phoneGlyph}|${settingsGlyph}|${hintText}`
    if (!force && sig === lastQuickWorldSig) return
    lastQuickWorldSig = sig
    qmBindPill.textContent = bindPill
    qmSummonBtn.hidden = !canSummon
    qmSummonBtn.disabled = !canSummon
    qmSummonKbd.textContent = summonGlyph
    qmRepairBtn.hidden = !canRepair
    qmRepairBtn.disabled = !canRepair
    qmRepairKbd.textContent = repairGlyph
    qmRainBtn.setAttribute('aria-pressed', String(raining))
    qmRainState.textContent = raining ? 'On' : 'Off'
    qmClockOut.value = clockText
    qmPhoneKbd.textContent = phoneGlyph
    qmSettingsKbd.textContent = settingsGlyph
    qmHint.textContent = hintText
  }

  const syncQuickMenu = (force = false) => {
    renderQuickOffers(force)
    syncQuickWorld(force)
  }

  const hasOtherQuickModal = () =>
    html.classList.contains('phone-open') ||
    [...document.querySelectorAll('dialog[open], [aria-modal="true"], [popover]:popover-open, #ask.open')]
      .some((el) => el !== quickEl && !el.closest('[hidden]'))

  const setQuickMenu = (on: boolean) => {
    if (on === quickOpen) return
    if (on) {
      if (!o.engaged()) return
      if (open || root.classList.contains('open') || hasOtherQuickModal()) return
      const hsm = getActiveAppHsm()
      hsm.releasePointerLock('quick-menu')
      quickPrevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      quickOpen = true
      quickEl.hidden = false
      quickEl.dataset.padMenu = ''
      html.classList.add('quick-menu-open')
      leaveQuickModal ??= hsm.pushModal({
        id: 'quick-menu',
        kind: 'quick-menu',
        priority: 10,
        pausesSim: false,
        releasesPointerLock: false,
        blocksSettingsEscape: true,
        captureKeys: true,
        onKeyDown: (ev) => handleQuickMenuKeyDown(ev),
        onEscape: () => { setQuickMenu(false); return true },
      })
      leaveQuick = o.input.push({
        name: 'quick-menu',
        solid: true,
        still: true,
        text: true,
        cancel: () => setQuickMenu(false),
      })
      syncQuickMenu(true)
      const items = quickFocusables()
      const first = items.find((el) => el !== qmCloseBtn) ?? items[0]
      first?.focus({ focusVisible: true } as FocusOptions)
      return
    }
    endQuickHold()
    quickOpen = false
    quickEl.hidden = true
    delete quickEl.dataset.padMenu
    html.classList.remove('quick-menu-open')
    leaveQuickModal?.()
    leaveQuickModal = null
    leaveQuick?.()
    leaveQuick = null
    const restore = quickPrevFocus
    quickPrevFocus = null
    if (restore && restore.isConnected && restore.getClientRects().length > 0 && !quickEl.contains(restore)) {
      restore.focus()
    } else if (document.activeElement instanceof HTMLElement && quickEl.contains(document.activeElement)) {
      document.activeElement.blur()
    }
  }

  qmCloseBtn.addEventListener('click', () => setQuickMenu(false))
  qmSummonBtn.addEventListener('click', () => {
    setQuickMenu(false)
    if (quickActions.summonCar) quickActions.summonCar()
    else getGlobalEngine()?.summonCar?.()
  })
  qmRepairBtn.addEventListener('click', () => {
    setQuickMenu(false)
    quickActions.repairCar?.()
  })
  qmRainBtn.addEventListener('click', () => {
    if (quickActions.toggleRain) quickActions.toggleRain()
    else {
      const sky = getGlobalEngine()?.realmControls?.sky
      if (sky) sky.set(sky.weather === 'rain' ? 'clear' : 'rain')
    }
    syncQuickWorld(true)
  })
  const stepQuickHour = (delta: number) => {
    if (quickActions.stepHour) quickActions.stepHour(delta)
    else {
      const sky = getGlobalEngine()?.realmControls?.sky
      if (sky) sky.glide((sky.hour ?? 12) + delta)
    }
    syncQuickWorld(true)
  }
  qmHourBackBtn.addEventListener('click', () => stepQuickHour(-0.5))
  qmHourFwdBtn.addEventListener('click', () => stepQuickHour(0.5))
  qmPhoneBtn.addEventListener('click', () => {
    setQuickMenu(false)
    if (quickActions.openPhone) quickActions.openPhone()
    else getGlobalEngine()?.phone?.toggle?.()
  })
  qmSettingsBtn.addEventListener('click', () => {
    setQuickMenu(false)
    if (quickActions.openSettings) quickActions.openSettings()
    else getGlobalEngine()?.realmControls?.fold?.(false)
  })

  // Capture-phase keyboard handling while Quick Menu is open, routed via AppHsm (#1493):
  // prevents Escape from falling through to Settings and ArrowUp from leaking through to Phone.
  const handleQuickMenuKeyDown = (ev: KeyEventLike): boolean => {
    if (!quickOpen) return false
    const e = ev as unknown as KeyboardEvent
    if (e.code === 'Escape' || e.key === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      setQuickMenu(false)
      return true
    }
    if (!e.repeat && !e.altKey && !e.ctrlKey && !e.metaKey && actions.matches('quickMenu', e.code)) {
      e.preventDefault()
      e.stopImmediatePropagation()
      setQuickMenu(false)
      return true
    }
    if (e.code === 'Tab' || e.code === 'ArrowDown' || e.code === 'ArrowUp') {
      const items = quickFocusables()
      if (!items.length) return false
      e.preventDefault()
      e.stopImmediatePropagation()
      const cur = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1
      const stepBy = (e.code === 'ArrowUp' || (e.code === 'Tab' && e.shiftKey)) ? -1 : 1
      const nextIdx = cur < 0 ? (stepBy < 0 ? items.length - 1 : 0) : (cur + stepBy + items.length) % items.length
      items[nextIdx]?.focus({ focusVisible: true } as FocusOptions)
      return true
    }
    return false
  }

  addEventListener('pointerdown', (e) => {
    if (!quickOpen) return
    if (e.target instanceof Node && quickEl.contains(e.target)) return
    setQuickMenu(false)
  }, true)

  const onQuickMenuKey = (e: KeyboardEvent) => {
    if (!o.engaged() || e.altKey || e.ctrlKey || e.metaKey) return false
    if (e.repeat) return quickOpen
    if (quickOpen) {
      setQuickMenu(false)
      return true
    }
    if (open || root.classList.contains('open') || hasOtherQuickModal()) return false
    setQuickMenu(true)
    return quickOpen
  }
  let boundQuickCode = ''
  let unbindQuickKey: (() => void) | null = null
  const syncQuickKeyBinding = () => {
    const next = actions.codeOf('quickMenu')
    if (next === boundQuickCode) return
    unbindQuickKey?.()
    unbindQuickKey = null
    boundQuickCode = next
    if (next) unbindQuickKey = o.input.always(next, onQuickMenuKey) ?? null
  }
  syncQuickKeyBinding()

  actions.onChange(() => {
    wandKeyed()
    lastHeldKey = ''
    syncQuickKeyBinding()
    if (quickOpen) syncQuickMenu(true)
  })

  // Keys: toolWheel opens the wheel when held, swaps back when tapped (wheel), or goes to the next tool (context, quiet).
  const tools = mode === 'wheel' ? null : root.querySelector<HTMLElement>('.tools')
  // (realm-ui lays the bank along the bottom on a desk; here it stands in a column at the right edge.)
  // (Set every frame it is not so, below: realm-ui lays the bank again when the pointer's kind changes.)
  let flashUntil = 0
  const flash = () => { flashUntil = performance.now() + 1600 }
  o.input.push({
    name: 'tools',
    key(code, e) {
      if (!o.engaged()) return false
      if (code === TOOL_WHEEL) { if (mode === 'wheel') { byHold = false; choose(!open) } else { next(1); flash() } return true }
      // 1 to 8 take the wheel's slot of that number (#1330), as printed on it; the realm's own numbers past 8 are not the
      // wheel's, so they take nothing here. (The wand's own numbers, while it is held, are its.)
      if (mode === 'wheel' && !o.wand?.held && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const d = /^Digit([1-8])$/.exec(code)
        if (d) { if (!e.repeat) takeSlot(Number(d[1]) - 1); return true }
        if (/^(Digit9|Digit0|Minus|Equal)$/.test(code)) return true
      }
      if (!actions.matches('toolWheel', code) || e.altKey || e.ctrlKey || e.metaKey) return false
      e.preventDefault()
      if (e.repeat || tabTimer) return true
      if (mode !== 'wheel') { next(e.shiftKey ? -1 : 1); flash(); return true }
      // (Opened only once it is held: a tap must not stop the body, which the open pie does.)
      tabTimer = setTimeout(() => { tabTimer = 0; if (o.engaged() && o.input.live('tools')) { byHold = true; choose(true) } }, TAB_HOLD_MS) as unknown as number
      return true
    },
    cancel() { if (tabTimer) { clearTimeout(tabTimer); tabTimer = 0 } },
    // On foot the mouse's wheel goes through the tools (flying, it is still the speed).
    wheel(dy) { if (mode === 'wheel' || !o.me.on) return false; next(dy > 0 ? 1 : -1); flash(); return true },
  })
  // (Opened from the keyboard, a click with no pointer, the focus goes to the tool held, so a reader says where it is.)
  held.addEventListener('click', () => { byHold = false; choose(!open) })
  // Enter on the focused key opens the wheel there, the focus on the tool held: the key has it before the page's own (Enter
  // opens the line to ask on). Jump is the world's even here (it jumps, and opens the canopy): the key does not take it.
  // Escape gives the keys back to the world.
  held.addEventListener('keydown', (e) => {
    if (open) return
    if (actions.matches('jump', e.code)) { e.preventDefault(); return }
    if (e.code === 'Escape') { held.blur(); return }
    if (e.code !== 'Enter') return
    e.preventDefault(); e.stopPropagation()
    if (e.repeat) return
    byHold = false; byKeys = true; choose(true); point(entryOf(current())); slots[at]?.focus()
  })
  // By touch: down on the tool's key opens the wheel; a slide onto a wedge and let go picks it, a tap leaves it open for a tap on one.
  let slide: { id: number; x: number; y: number; far: boolean } | null = null
  toolkey.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    if (mode !== 'wheel') { next(1); flash(); return }
    if (open) { choose(false); return }
    try { toolkey.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
    byHold = false; slide = { id: e.pointerId, x: e.clientX, y: e.clientY, far: false }; choose(true)
  })
  // (Over the disc only: the key is off to one side of it, and a twitch of the finger there is no direction.)
  toolkey.addEventListener('pointermove', (e) => {
    if (!slide || slide.id !== e.pointerId || (!slide.far && Math.hypot(e.clientX - slide.x, e.clientY - slide.y) < 22)) return
    slide.far = true
    const i = pie.at(e.clientX, e.clientY, true)
    if (i !== at) point(i)
  })
  const lift = (e: PointerEvent) => { if (!slide || slide.id !== e.pointerId) return; const far = slide.far; slide = null; if (far) choose(false, at >= 0) }
  toolkey.addEventListener('pointerup', lift)
  // (A slide the system took away, a gesture of its own, is no choice: the wheel closes as it was.)
  toolkey.addEventListener('pointercancel', (e) => { if (!slide || slide.id !== e.pointerId) return; slide = null; choose(false) })
  // A press of the page's own that the hand made gives the keys back to the world (as realm-ui does).
  for (const el of [held, toolkey]) el.addEventListener('pointerup', () => setTimeout(() => el.blur()))

  // ── The place's name: shown for a few seconds when it changes (bay.ts writes it) ──
  let arrived = 0
  let placeName = ''
  const named = () => { arrived = performance.now() }
  // (bay.ts writes `street · nearest address` every half second: only another street is an arrival, not the next house number.)
  const street = (el: Element) => (el.textContent ?? '').split('·')[0].trim()
  const watchName = () => { const where = document.getElementById('where'); if (!where) return false; new MutationObserver(() => { const now = street(where); if (now !== placeName) { placeName = now; named() } }).observe(where, { childList: true, characterData: true, subtree: true }); placeName = street(where); return true }
  if (!watchName()) { const wait = setInterval(() => { if (watchName()) clearInterval(wait) }, 500) }

  // ── quiet: the controls are put away while the picture holds the pointer, and by touch a moment after the last touch ──
  // (Idle is no pointer down for five seconds: a thumb steering, or a finger on the hour's fader, is not idle however long it stays.)
  let touched = performance.now()
  const down = new Set<number>()
  addEventListener('pointerdown', (e) => { down.add(e.pointerId); touched = performance.now() }, true)
  for (const t of ['pointerup', 'pointercancel'] as const) addEventListener(t, (e) => { down.delete(e.pointerId); touched = performance.now() }, true)
  const idle = (now: number) => down.size === 0 && now - touched > 5000 && !root.classList.contains('open')

  // ── Every frame ──
  let shownTool = -2, b: Box | null = null, inside = false, stickOver = false, panelWas = false
  let looked = false, floatShown = false, askWasOpen = false, lastTouch = coarse.matches
  const CUES_PREF = 'vw.cuesRetired.v1'
  const did = { chute: 0, flew: false, landed: 0 }
  try {
    const raw = save.prefs.getItem(CUES_PREF)
    if (raw) {
      const p = JSON.parse(raw) as Partial<typeof did>
      if (typeof p.chute === 'number' && Number.isFinite(p.chute)) did.chute = Math.max(0, Math.min(99, p.chute | 0))
      if (typeof p.flew === 'boolean') did.flew = p.flew
      if (typeof p.landed === 'number' && Number.isFinite(p.landed)) did.landed = Math.max(0, Math.min(99, p.landed | 0))
    }
  } catch { /* unreadable pref starts fresh */ }
  const saveDid = () => { try { save.prefs.setItem(CUES_PREF, JSON.stringify(did)) } catch { /* not kept */ } }
  let wasOn = true, wasCanopy = false, flyingSince = 0, afootMs = 0, offSince = 0
  let lastKitScan = -Infinity, wasRiding = false, wasDriving = false, wasShooter = false, wasReloadVis = false, kitPending = false, touchDecorated = false
  let lastHeldKey = ''
  let askEl: HTMLElement | null = null
  let reloadEl: HTMLElement | null = null
  let askVoxelEl: HTMLElement | null = null
  let aimMetAt = -Infinity
  let driveEl: HTMLElement | null = null, wasDriveVis = false
  placeEnterKey()
  let cuePos: [number, number] | null = null
  let aimElCache: HTMLElement | null = null
  let cueReadShown: HTMLElement = fly
  let cueReadChute = false, cueReadFly = false, cueReadLand = false, cueReadAimBody = false
  const cueLayout = cachedLayoutRead(() => {
    const cueZoom = hudZoom(cues)
    // Measure each active cue element directly (valid even before `.on` is toggled because `.cue` always lays out its
    // intrinsic box) so all DOM reads batch strictly before class/style writes (#1491).
    let rawW = 0, rawH = 0, activeCount = 0
    for (const [el, on] of [[chute, cueReadChute], [fly, cueReadFly], [land, cueReadLand]] as const) {
      if (!on) continue
      rawW = Math.max(rawW, el.offsetWidth)
      rawH += el.offsetHeight
      activeCount++
    }
    if (activeCount > 1) rawH += 6 * (activeCount - 1)
    if (!rawW || !rawH) { rawW = cues.offsetWidth; rawH = cues.offsetHeight }
    const w = rawW * cueZoom, h = rawH * cueZoom
    const { lift, bleed } = solidOf(cueReadShown)
    const keys: Box[] = []
    for (const el of root.querySelectorAll<HTMLElement>('.act .use, .act .shoot, .act .reload, .act .aim, .act .up, .act .down, .act .walks, .act .toolkey, .held, [data-panel="ammo-vitals"]')) {
      if (!el.offsetParent) continue
      const r = el.getBoundingClientRect(), k = solidOf(el)
      keys.push({ left: r.left - k.lift - k.bleed, top: r.top - k.lift - k.bleed, right: r.right + k.bleed, bottom: r.bottom + k.bleed })
    }
    for (const el of document.querySelectorAll<HTMLElement>('#minimap, #ask-row, #where, [data-panel="phone-trigger"], [data-panel="radio-trigger"]')) {
      if (!el.offsetParent) continue
      const r = el.getBoundingClientRect(), k = solidOf(el)
      keys.push({ left: r.left - k.lift - k.bleed, top: r.top - k.lift - k.bleed, right: r.right + k.bleed, bottom: r.bottom + k.bleed })
    }
    if (!aimElCache || !aimElCache.isConnected) aimElCache = document.getElementById('aim')
    const aimVisible = Boolean(aimElCache && (aimElCache.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true))
    const aimActive = Boolean(aimElCache && (aimVisible || cueReadAimBody || html.classList.contains('aim-body')))
    const aimClear = 14
    let aimBox: Box | null = null
    if (aimActive && aimElCache) {
      const r = aimElCache.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) aimBox = { left: r.left - aimClear, top: r.top - aimClear, right: r.right + aimClear, bottom: r.bottom + aimClear }
    }
    return { zoom: cueZoom, w, h, lift, bleed, keys, aimBox }
  }, 500)
  // (Written only when it moves: a style written a frame, even the value it had, is a style the browser works out again.)
  const placed = new WeakMap<HTMLElement, string>()
  // x and y are screen px; the element draws at the HUD zoom (#1184), so its own px are screen px over that zoom.
  const place = (el: HTMLElement, x: number, y: number, zoom?: number) => { const z = zoom ?? hudZoom(el), v = `${Math.round(x / z)}px ${Math.round(y / z)}px`; if (placed.get(el) !== v) { placed.set(el, v); el.style.translate = v } }
  o.watch((gap) => {
    flushKit()
    // (The wheel's keys are gone from under it, a menu or a death pushed over it: it goes too, and the world's pace with it.)
    if (open && !o.input.live('choosing')) choose(false)
    const eng = o.engaged()
    if (o.ui.kit && !looked) {
      looked = true
      refreshAll(o.ui.kit)
    }
    if (!eng) return
    const now = performance.now(), touch = coarse.matches
    if (wandKey) wandKeyed()
    // Ensure Ask collapsed trigger voxel backing & dynamically mounted riding keys are adopted into slim.
    // Scan immediately on state transitions or while a batched vehicle mount is draining; otherwise poll at ~0.7 Hz
    // so steady-state traversal avoids frequent querySelectorAll + offsetWidth layout reads.
    if (o.ui.kit) {
      if (!askEl || !askEl.isConnected) askEl = document.getElementById('ask')
      if (!reloadEl || !reloadEl.isConnected) reloadEl = root.querySelector<HTMLElement>('.act .reload')
      const askOpen = !!askEl?.classList.contains('open')
      const riding = html.classList.contains('riding')
      const driving = riding && html.classList.contains('driving')
      const shooterActive = html.classList.contains('shooter-hud')
      const reloadVis = Boolean(reloadEl && !reloadEl.hidden)
      if (!driveEl || !driveEl.isConnected) driveEl = root.querySelector<HTMLElement>('.act .drive')
      const driveVis = Boolean(driveEl && !driveEl.hidden)
      const stateChanged = askOpen !== askWasOpen || riding !== wasRiding || driving !== wasDriving || shooterActive !== wasShooter || reloadVis !== wasReloadVis || driveVis !== wasDriveVis || touch !== lastTouch
      if (stateChanged || kitPending || now - lastKitScan >= 1500) {
        lastKitScan = now
        kitPending = false
        if (!wandKey) wandKeyed()
        if (!askVoxelEl || !askVoxelEl.isConnected) askVoxelEl = document.querySelector<HTMLElement>('#ask-row .ask-voxel')
        const askVoxel = askVoxelEl
        if (askVoxel && !askOpen) {
          const needAdopt = !askVoxel.hasAttribute('data-vx-live')
          const needRefresh = !needAdopt && (askWasOpen || lastTouch !== touch)
          if ((needAdopt || needRefresh) && askVoxel.offsetWidth && askVoxel.offsetHeight) {
            if (needAdopt) o.ui.kit.adopt(askVoxel)
            else o.ui.kit.refresh?.(askVoxel)
          }
        }
        askWasOpen = askOpen
        wasRiding = riding
        wasDriving = driving
        wasShooter = shooterActive
        wasReloadVis = reloadVis
        wasDriveVis = driveVis
        // The phone & radio keys beside Settings, slim voxel keys as the gear is (#255): made after the kit's first
        // look round, and shown and put away by display, so each is taken up whenever it is seen and not yet drawn.
        if (!touch) for (const el of document.querySelectorAll<HTMLElement>('[data-panel="phone-trigger"] .vx-button:not([data-vx-live]), [data-panel="radio-trigger"] .vx-button:not([data-vx-live])')) if (el.offsetWidth && el.offsetHeight) o.ui.kit.adopt(el)
        if (riding) {
          const els = document.querySelectorAll<HTMLElement>('[data-panel="living"] :is(.vx-button, .vx-recess)')
          // Pass 1: icon decoration (DOM writes only) before reading layout to avoid 12x style/layout thrashing on mount (#255).
          if (driving && touch) {
            for (const el of els) {
              const act = el.dataset.act ?? ''
              if (DRIVE_ICONS[act]) decorateAction(el, DRIVE_ICONS[act], el.textContent?.trim() || act)
            }
          }
          // Pass 2: budget kit.adopt() to 2 buttons per frame so mounting a vehicle on mobile never stalls the main thread.
          const toAdopt: HTMLElement[] = []
          for (const el of els) {
            // (Driving by touch the keys are lenses, #1333: only the wheel's recess is the kit's.)
            if (driving && touch && el.classList.contains('vx-button')) continue
            if (!el.hasAttribute('data-vx-live') && el.offsetWidth && el.offsetHeight) {
              toAdopt.push(el)
              if (toAdopt.length >= 2) { kitPending = true; break }
            }
          }
          for (const el of toAdopt) o.ui.kit.adopt(el)
        } else if (!touch) {
          for (const el of document.querySelectorAll<HTMLElement>('[data-panel="summon"] .vx-button:not([data-vx-live]), #realm .act .vx-button:not([data-vx-live])')) {
            if (el.offsetWidth && el.offsetHeight) o.ui.kit.adopt(el)
          }
        }
        if (lastTouch !== touch) {
          lastTouch = touch
          refreshAll(o.ui.kit)
        }
      }
    } else if (!wandKey && now - lastKitScan >= 160) {
      lastKitScan = now
      wandKeyed()
    }
    // Decorate touch action buttons with crisp SVG icons once mounted.
    if (touch && !touchDecorated) {
      const useEl = root.querySelector<HTMLElement>('.act .use')
      const shootEl = root.querySelector<HTMLElement>('.act .shoot')
      const reloadEl = root.querySelector<HTMLElement>('.act .reload')
      const aimEl = root.querySelector<HTMLElement>('.act .aim')
      const upEl = root.querySelector<HTMLElement>('.act .up')
      const walksEl = root.querySelector<HTMLElement>('.act .walks')
      const downEl = root.querySelector<HTMLElement>('.act .down')
      decorateAction(useEl, '<span class="ic"></span>', 'Use')
      decorateAction(shootEl, SHOOT_SVG, 'Shoot')
      decorateAction(reloadEl, RELOAD_SVG, 'Reload')
      decorateAction(aimEl, AIM_SVG, 'Aim')
      decorateAction(upEl, JUMP_SVG + CHUTE_SVG, 'Jump')
      decorateAction(walksEl, FLY_SVG + WALK_SVG, 'Fly')
      decorateAction(downEl, DOWN_SVG, 'Down')
      if (useEl && shootEl && reloadEl && aimEl && upEl && walksEl && downEl) touchDecorated = true
    } else if (!touch) {
      touchDecorated = false
    }
    if (touch && now - lensAt >= 250) {
      lensAt = now
      // (The driving keys' pictures first, without the kit too: a page with no kit still has them.)
      if (html.classList.contains('driving')) for (const el of document.querySelectorAll<HTMLElement>('[data-panel="living"] .vx-button')) { const act = el.dataset.act ?? ''; if (DRIVE_ICONS[act]) decorateAction(el, DRIVE_ICONS[act], el.textContent?.trim() || act) }
      lensUp()
    }
    // (Come in: where one is, said once on arrival.)
    if (!inside) { inside = true; named(); afootMs = 0; wasOn = o.me.on }
    if (tools && tools.dataset.vxWay !== 'down') { tools.dataset.vxWay = 'down'; o.ui.kit?.refresh?.(tools) }
    const s = safe(), vw = innerWidth, vh = innerHeight
    b = body()
    const all = parts()
    // The aim's dot is not laid over the body: where the eye comes in close behind it (a thumb on the body walks it
    // back, on a phone on its side) the middle of the picture is the body, and the body is the mark then. (The dot as
    // drawn, index.html #aim: 5 px and its 1 px ring. Standing on a phone on its side the head is 4 px under it.)
    // It comes back only once clear for 300 ms: walking, the head bobs across it (10 times a second, measured).
    // Shoulder aim keeps the body on screen. A head inside the crosshair
    // must never hide it, even during the carry dot's 300 ms cooldown.
    const aimHalf = 3.5
    const dot: Box = { left: vw / 2 - aimHalf, top: vh / 2 - aimHalf, right: vw / 2 + aimHalf, bottom: vh / 2 + aimHalf }
    if (all.some((p) => meets(dot, p))) aimMetAt = now
    const wantAimBody = !shooterTelemetry?.raised && now - aimMetAt < 300
    // The tool's name and crisp icon on its keys (and on the mobile Use button).
    const t = current()
    if (t >= 0 && recent[0] !== t) { const k = recent.indexOf(t); if (k >= 0) recent.splice(k, 1); recent.unshift(t); recent.length = Math.min(recent.length, 16) }
    if (t !== shownTool) {
      shownTool = t
      const label = t < 0 ? 'Holstered' : name(t), ic = toolSvg(label)
      // (The pod: the tool's crisp voxel silhouette and its whole name; nothing at all while holstered, #1329.)
      held.querySelector('.ic')!.innerHTML = toolIcon(label) || ic
      held.querySelector('.name')!.textContent = label
      html.classList.toggle('holstered', t < 0)
      const wheelGlyph = o.input.device === 'pad' ? PAD.lb : actions.glyph('toolWheel', 'keyboard')
      held.setAttribute('aria-label', t < 0 ? `Holstered. Tap ${wheelGlyph} to draw or hold ${wheelGlyph} to choose a tool` : `Tool: ${label}. Tap ${wheelGlyph} to holster or hold ${wheelGlyph} to choose another`)
      toolkey.querySelector('.ic')!.innerHTML = ic
      toolkey.querySelector('.name')!.textContent = short(label)
      toolkey.setAttribute('aria-label', mode === 'wheel' ? `Tool: ${label}. Hold and slide to choose another` : `Tool: ${label}. Tap for the next`)
      const useIc = root.querySelector<HTMLElement>('.act .use .ic')
      if (useIc) useIc.innerHTML = ic
      if (o.ui.kit && toolkey.offsetWidth) o.ui.kit.refresh?.(toolkey)
      cueLayout.invalidate()
    }
    // Ensure Use icon is populated once decorated even if tool did not change this frame.
    if (touch) {
      const useIc = root.querySelector<HTMLElement>('.act .use .ic')
      if (useIc && !useIc.firstElementChild) useIc.innerHTML = toolSvg(t < 0 ? 'Holstered' : name(t))
    }
    // What has been done, for the cues.
    const inInterior = html.classList.contains('in-interior')
    let didChanged = false
    if (o.me.canopy && !wasCanopy) { did.chute++; didChanged = true }
    wasCanopy = o.me.canopy
    // (Riding takes the body off its feet and puts it down again: that is neither a flight nor a landing.)
    if (o.vehicle?.() || inInterior) wasOn = true
    else {
      if (!o.me.on && wasOn) { if (!did.flew) didChanged = true; did.flew = true; flyingSince = now }
      if (o.me.on && !wasOn) { did.landed++; didChanged = true }
      wasOn = o.me.on
    }
    if (didChanged) saveDid()
    // (Off one's feet for more than half a second is a fall; a hop on a roof is over before then.)
    const off = !inInterior && o.me.on && o.me.aloft && !o.me.canopy
    if (!off) offSince = 0
    else if (!offSince) offSince = now
    const falling = off && now - offSince > 500
    const cueChute = !inInterior && falling && did.chute < 3
    // On mobile the Fly button is already visible in the thumb cluster: no redundant floating banner over the character.
    // On desktop show a brief, subtle [B] Fly cue for 12s of on-foot time on first arrival.
    if (!inInterior && !o.vehicle?.() && o.me.on && !o.me.aloft) afootMs += Math.min(gap, 100)
    const cueFly = !shooterTelemetry?.raised && !shooterTelemetry?.ads && !inInterior && !touch && !o.vehicle?.() && o.me.on && !o.me.aloft && !did.flew && afootMs < 12_000
    const cueLand = !inInterior && !touch && !o.me.on && did.landed < 2 && now - flyingSince < 5000
    // (By touch the Chute key's picture, not its name: "[Chute] Parachute" said the same thing twice, #255.)
    // (Each cue names the key of the device used last: a pad's own button, not a key it does not have. #382)
    const pad = o.input.device === 'pad'
    const dev = pad ? 'pad' : touch ? 'touch' : 'keyboard'
    if (cueChute) say(chute, pad ? PAD.a : touch ? 'Chute' : actions.glyph('jump', 'keyboard'), 'Parachute', touch && !pad ? CHUTE_SVG : undefined)
    if (cueFly) say(fly, actions.glyph('fly', dev), 'Fly')
    if (cueLand) say(land, actions.glyph('fly', dev), 'Walk')
    const heldKey = pad ? PAD.lb : actions.glyph('toolWheel', 'keyboard')
    const rewindKey = actions.glyph('rewind', pad ? 'pad' : 'keyboard')
    if (heldKey !== lastHeldKey) {
      lastHeldKey = heldKey
      held.title = pad ? `LB · Choose tool   ${rewindKey} · Stop or start time` : `${heldKey} (hold) · Choose tool   ${heldKey} (tap) · Swap back   ${rewindKey} · Rewind time`
      held.setAttribute('aria-label', t < 0 ? `Holstered. Tap ${heldKey} to draw or hold ${heldKey} to choose a tool` : `Tool: ${name(t)}. Tap ${heldKey} to holster or hold ${heldKey} to choose another`)
    }
    const drawer = touch && root.classList.contains('open')
    const anyCue = cueChute || cueFly || cueLand
    const free = anyCue && !open && !quickOpen && !drawer && !root.querySelector('.egg-line:not([hidden])') && !document.querySelector('#choice:not([hidden]), #ask.open, #connect[open], #radio-picker[open], #ai-line:not([hidden])')
    const wantChute = cueChute && free
    const wantFly = cueFly && free
    const wantLand = cueLand && free
    const cueActive = wantChute || wantFly || wantLand
    const shownCue = wantChute ? chute : wantFly ? fly : land

    // Read phase: batch cached/dirty-checked layout reads strictly BEFORE class/style writes (#1491).
    let cueGeom: { zoom: number; w: number; h: number; lift: number; bleed: number; keys: Box[]; aimBox: Box | null } | null = null
    if (cueActive) {
      cueReadShown = shownCue
      cueReadChute = wantChute
      cueReadFly = wantFly
      cueReadLand = wantLand
      cueReadAimBody = wantAimBody
      const cueBits = (wantChute ? 1 : 0) | (wantFly ? 2 : 0) | (wantLand ? 4 : 0)
      const layoutKey = `${vw}x${vh}|${touch ? 1 : 0}|${drawer ? 1 : 0}|${inInterior ? 1 : 0}|${wantAimBody ? 1 : 0}|${t}|${cueBits}|${said.get(shownCue) ?? ''}|${shownCue.hasAttribute('data-vx-live') ? 1 : 0}`
      cueGeom = cueLayout.get(layoutKey, now)
    }

    // Write phase: apply class toggles after layout reads so steady frames trigger zero synchronous reflows.
    html.classList.toggle('aim-body', wantAimBody)
    html.classList.toggle('drawer', drawer)
    for (const [el, want] of [[chute, wantChute], [fly, wantFly], [land, wantLand]] as const) {
      const was = el.classList.contains('on')
      if (was !== want) el.classList.toggle('on', want)
      if (want && !was && o.ui.kit) {
        const kbd = el.querySelector<HTMLElement>('.vx-kbd')
        if (kbd) o.ui.kit.refresh?.(kbd)
        o.ui.kit.refresh?.(el)
        cueLayout.invalidate()
      }
    }
    // Beside the body, on the side with more room; with no body seen, in the middle a third of the way up.
    const frameMs = Math.max(0, Math.min(gap, 100))
    if (cueActive && cueGeom) {
      const { zoom: cueZoom, w, h, lift, bleed, keys, aimBox } = cueGeom
      const up = lift + bleed, gapPx = 18
      let x: number, y: number
      if (b) {
        const right = vw - s.right - 16 - b.right, left = b.left - s.left - 16
        const room = w + up + bleed + gapPx
        if (right >= room || left >= room) {
          x = right >= room ? b.right + up + gapPx : b.left - bleed - gapPx - w
          y = Math.max(s.top + 72, Math.min(vh - s.bottom - h - 120, (b.top + b.bottom) / 2 - h))
        } else { x = (b.left + b.right - w) / 2; y = Math.max(s.top + 88 + up, b.top - h - bleed - 56) }
      } else { x = (vw - w) / 2; y = Math.max(s.top + 72, vh - s.bottom - h - 78) }
      x = Math.max(s.left + 12 + up, Math.min(vw - s.right - 12 - w - bleed, x))
      // Clear of the keys, minimap, street name, phone/radio triggers, ask pill, and center #aim reticle too (#304):
      // keep a single crisp 14 px margin around #aim (avoiding double-padding) and hold clearance across transient
      // `aim-body` reticle hides so the cue stays steady instead of dropping into center screen and hopping back.
      const hitsBox = (cx: number, cy: number, box: Box) => cx - up < box.right && cx + w + bleed > box.left && cy - up < box.bottom && cy + h + bleed > box.top
      const cardAt = (cx: number, cy: number): Box => ({ left: cx - up, top: cy - up, right: cx + w + bleed, bottom: cy + h + bleed })
      const hitsBody = (cx: number, cy: number) => {
        const c = cardAt(cx, cy)
        return all.some((p) => meets(c, { left: p.left - 12, top: p.top - 12, right: p.right + 12, bottom: p.bottom + 12 }))
      }
      for (const k of keys) if (hitsBox(x, y, k)) y = Math.min(y, k.top - gapPx - h - bleed)
      if (aimBox && hitsBox(x, y, aimBox)) {
        const aboveY = Math.floor(aimBox.top - h - bleed - 1)
        const belowY = Math.ceil(aimBox.bottom + up + 1)
        const fitsY = (cy: number) => cy - up >= s.top + 20 && cy + h + bleed <= vh - s.bottom && !keys.some((k) => hitsBox(x, cy, k)) && !hitsBody(x, cy)
        if (fitsY(aboveY)) y = aboveY
        else if (fitsY(belowY)) y = belowY
        else y = aboveY
      }
      y = Math.max(s.top + 20 + up, y)
      const isClearAt = (cx: number, cy: number) => {
        const c = cardAt(cx, cy)
        return !(aimBox && meets(c, aimBox)) && !keys.some((k) => hitsBox(cx, cy, k)) && !hitsBody(cx, cy) && c.top >= s.top && c.bottom <= vh - s.bottom && c.left >= s.left && c.right <= vw - s.right
      }
      let drawX = x, drawY = y
      if (cuePos && !reducedMotion.matches) {
        const k = 1 - Math.exp(-frameMs / 70)
        const sx = cuePos[0] + (x - cuePos[0]) * k
        const sy = cuePos[1] + (y - cuePos[1]) * k
        if (Math.hypot(x - sx, y - sy) >= 0.5 && isClearAt(sx, sy)) {
          drawX = sx
          drawY = sy
        }
      }
      place(cues, drawX, drawY, cueZoom)
      const card = cardAt(drawX, drawY)
      const hitsAim = Boolean(aimBox && meets(card, aimBox))
      const hideCue = hitsAim || hitsBody(drawX, drawY) || card.top < s.top || card.bottom > vh - s.bottom || card.left < s.left || card.right > vw - s.right
      const vis = hideCue ? 'hidden' : ''
      if (cues.style.visibility !== vis) cues.style.visibility = vis
      cuePos = hideCue ? null : [drawX, drawY]
    } else {
      cuePos = null
    }
    // The stick, where the thumb is; not drawn at all where that is over the body (the thumb is the mark then, and the body is seen).
    const th = o.input.thumb, r = 56
    html.classList.toggle('thumb-down', !!th)
    const well = (m: number): Box | null => th && { left: th.from[0] - r - m, top: th.from[1] - r - m, right: th.from[0] + r + m, bottom: th.from[1] + r + m }
    const near = (m: number) => { const w = well(m); return !!w && all.some((p) => meets(w, p)) }
    stickOver = !!th && (stickOver ? near(16) : near(0))
    const over = stickOver
    const stickNow = !!th && !over
    float.classList.toggle('on', stickNow)
    if (stickNow && !floatShown && o.ui.kit) {
      o.ui.kit.refresh?.(float)
      o.ui.kit.refresh?.(cap)
    }
    floatShown = stickNow
    if (stickNow && th) {
      place(float, th.from[0], th.from[1])
      let dx = th.at[0] - th.from[0], dy = th.at[1] - th.from[1]
      const far = Math.hypot(dx, dy)
      if (far > 32) { dx *= 32 / far; dy *= 32 / far }
      // (A slide steers across only, drive-touch.ts: its cap does not go up or down.)
      place(cap, dx, html.classList.contains('steer-slide') ? 0 : dy)
    }
    // While the radial tool wheel is open, the body stands: what is held to move it is let go each frame, before
    // it is read (person.ts). (Keys only: by touch a thumb on the stick still steers, as one moves while changing a weapon
    // in a game on a phone.)
    if (open) {
      for (const code of MOVES) o.input.hold(code, false)
      for (const moveId of ['moveForward', 'moveBack', 'moveLeft', 'moveRight', 'sprint', 'jump', 'crouch'] as const) {
        o.input.hold(actions.codeOf(moveId), false)
      }
    }
    // The sky's panel opened over the tools: the choice is left as it was. (As it opens: on a desk that came in by no
    // roof, the panel is open from the start, and was found to close the wheel the frame after E opened it.)
    const panelOpen = root.classList.contains('open')
    if (open && panelOpen && !panelWas) choose(false)
    if (quickOpen && (panelOpen || open)) setQuickMenu(false)
    if (quickOpen) syncQuickMenu()
    panelWas = panelOpen
    // The head is not turned while a tool is chosen. With the picture holding the pointer, what the mouse moved is the
    // wheel's: a direction from the middle, kept within reach, shown by a dot (inside the ring nothing is marked).
    if (open) { const [r, u] = o.input.turn(); aimBy(r, u) }
    // quiet: away while the picture holds the pointer (a desk) or a while after the last touch; a tool chosen shows its bank.
    if (mode !== 'context') {
      html.classList.toggle('away', touch ? idle(now) : o.input.locked)
      root.classList.toggle('rest', touch && idle(now))
    }
    if (tools) root.classList.toggle('flash', now < flashUntil)
    html.classList.toggle('arrived', now - arrived < 4500)
    // Keep reticle visibility synchronized on non-shooter swaps (holster / Charge / aimed spells / melee / build wand).
    html.classList.toggle('unarmed', !isReticleArmed())
    // Under the canopy the middle of the picture is the cloth: the aim's dot is put away until the feet are down.
    html.classList.toggle('hung', o.me.canopy)
    html.classList.toggle('freefall', falling)
    const frozen = getGlobalEngine()?.rewind?.state === 'frozen'
    if (timeStopPill.hidden === frozen) timeStopPill.hidden = !frozen
    const stopText = pad ? `TIME STOPPED · ${actions.glyph('rewind', 'pad')} to resume` : touch ? 'TIME STOPPED · Tap to resume' : `TIME STOPPED · ${actions.glyph('rewind', 'keyboard')} to resume`
    if (frozen && timeStopPill.textContent !== stopText) timeStopPill.textContent = stopText
  })
  return {
    mode,
    get hudMode() { return currentHudMode },
    body,
    parts,
    get choosing() { return open },
    choose: (on) => { byHold = false; choose(on) },
    get quickMenuOpen() { return quickOpen },
    quickMenu: (nextOpen) => setQuickMenu(nextOpen === undefined ? !quickOpen : nextOpen),
    setQuickMenuActions(nextActions) { quickActions = { ...nextActions } },
    setExperimental,
    get experimentalEnabled() { return experimentalEnabled },
    setShooter: syncShooterUi,
    setHitmarkers(enabled: boolean) {
      hitmarkersEnabled = Boolean(enabled)
      if (!hitmarkersEnabled && hitmarkerEl) {
        hitmarkerEl.classList.remove('on')
        hitmarkerEl.hidden = true
      }
    },
    flashHitmarker,
    get shooterState() {
      const reticle: 'dot' | 'cross' | 'scope' | 'none' =
        currentHudMode === 'drive' || currentHudMode === 'race' || currentHudMode === 'garage'
          ? 'none'
          : currentZoomStage > 0
            ? 'scope'
            : shooterTelemetry?.raised || currentHudMode === 'build'
              ? 'cross'
              : isReticleArmed()
                ? 'dot'
                : 'none'
      return {
        hudMode: currentHudMode,
        reticle,
        gapPx: currentGapPx,
        zoomStage: currentZoomStage,
        hitmarkersEnabled,
        reloading: currentReloading,
        reloadProgress: currentReloadProgress,
      }
    },
  }
}
