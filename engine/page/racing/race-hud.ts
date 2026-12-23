// The Race HUD: what a racer reads at speed, kept to a few plates in the corners (game-hud rules 1 and 2: the middle,
// and the bottom centre where the car is, stay the world's). Top left: Position (only against other racers) and Lap
// (only on a circuit), the plate gone when it has neither (game-hud rule 8). Top centre: the next
// checkpoint's chevron and distance. Top right: the Heat plate. Top left, under them: the split delta, once there is one to read (the bottom left is the corner map's). Bottom right: the
// speedometer with its RPM bar, three Nitro pips and the Ability ring. Over everything for a moment: the countdown on
// the grid, and the finish card after the line.
//
// `deriveHud` turns a state into plain strings and tones and is the whole of the logic; `raceHud` only puts those in
// the DOM, touching an element when its value changed. Nothing here reads the clock or the world: the caller passes
// the state each frame (the race's own clock, `raceTime`), so a paused race stays still and a test needs no timers.
// Everything shown is put as text, never as markup.
//
// The look is the kit's where the kit has a part: the plates are `.vx-card` slabs, the Heat status is a `.vx-badge`
// with a `.vx-lamp`, the finish card's keys are `.vx-button`s and every key's name is a `.vx-kbd`; the colours are
// its `--vx-*` tokens. `kit.adopt` gives them their voxels. The bars (RPM, Heat), the Nitro pips, the Ability ring and
// the chevron are drawn here in CSS and SVG: the kit's meter is a green channel that cannot flare at the redline or
// turn red, and it has no ring. (Not yet seen in the realm: see the guide.)

import { shareGame } from '../pwa-play.ts'
import { ABILITY_NAMES, type AbilityKind } from './abilities.ts'
import { HUD_REFLOW, mark } from '../pace-probe.ts'
import { speedInUnit, speedUnitLabel, type SpeedUnit } from '../hud-shell.ts'

/** The player's speed unit (hud-shell.ts owns it and its saved preference, `vw.speedUnit`). */
export type { SpeedUnit }
export type HeatStatus = 'clear' | 'evading' | 'busted' | 'cooldown'
export type RacePhase = 'grid' | 'racing' | 'finished'
export type DeltaTone = 'ahead' | 'behind' | 'even'
export type FinishAction = 'retry' | 'next' | 'free'

export interface RaceHudState {
  phase: RacePhase
  /** Seconds until the start, counting down to 0, while `phase` is 'grid'. */
  countdown: number
  /** Seconds since the start, on the race's own clock (stands still while paused). */
  raceTime: number
  /** 1-based place, and how many are racing. */
  position: number
  racers: number
  /** 1-based lap, and how many there are. */
  lap: number
  laps: number
  /** Whether the course is a circuit (laps of a loop): only then is the lap shown. A sprint or an open race runs once. */
  circuit: boolean
  /** The car's speed in metres a second. */
  speed: number
  /** Engine speed from 0 to 1; above `REDLINE` the bar flares. */
  rpm: number
  /** Nitro charges from 0 to `NITRO_PIPS`: whole numbers are full pips, the fraction fills the next. */
  nitro: number
  nitroActive: boolean
  ability: { kind: AbilityKind; /** 0 to 1. */ charge: number; active: boolean }
  /** Seconds against the reference run at the last split: negative is ahead, positive behind, null before the first. */
  splitDelta: number | null
  /** `level` is the bar's fill from 0 to 1 whatever the status (how aware the police are, how far gone the bust, how much cool-down is left). */
  heat: { status: HeatStatus; level: number }
  /** Where the next checkpoint is: `bearing` is radians off the car's nose (0 ahead, positive to the right), `distance` metres. */
  checkpoint: { bearing: number; distance: number } | null
  unit: SpeedUnit
  /** Settings' Show speedometer (hud-shell.ts): false puts away the speed, its unit and the RPM bar. Shown if not said. */
  showSpeedo?: boolean
}

export interface FinishResult {
  course?: { id: string; name: string }
  position: number
  racers: number
  /** Seconds. */
  totalTime: number
  bestLap: number | null
  copsWrecked: number
}

export const NITRO_PIPS = 3
export const REDLINE = 0.9
/** How long GO! stays up after the start, in race seconds. */
export const GO_HOLD = 0.9
/** A delta within this many seconds of nothing is shown as even. */
export const DELTA_EVEN = 0.005
/** Within this many radians of straight ahead the chevron is "on" the checkpoint. */
export const ON_COURSE = 0.2
export const HEAT_NAMES: Record<Exclude<HeatStatus, 'clear'>, string> = { evading: 'EVADING', busted: 'BUSTED', cooldown: 'COOLDOWN' }
/** The kit lamp's light for each Heat status: at work, caught, and calming down. */
export const HEAT_LIGHTS: Record<HeatStatus, string> = { clear: 'go', evading: 'accent', busted: 'stop', cooldown: 'go' }
export const FINISH_KEYS: Record<FinishAction, string> = { retry: 'KeyR', next: 'KeyN', free: 'KeyF' }

const FEET = 3.280839895, MILE = 1609.344
const clamp = (v: number, lo: number, hi: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo)

/** The speed as the plate reads it: a whole number in the chosen unit. */
export function formatSpeed(metresPerSecond: number, unit: SpeedUnit): string {
  return String(speedInUnit(Math.max(0, Number.isFinite(metresPerSecond) ? metresPerSecond : 0), unit))
}
export const unitLabel = speedUnitLabel

/** "1/6". */
export const formatPosition = (position: number, racers: number) => `${Math.max(1, Math.round(position))}/${Math.max(1, Math.round(racers))}`
/** "2/2", the lap kept inside the race. */
export const formatLap = (lap: number, laps: number) => { const n = Math.max(1, Math.round(laps)); return `${Math.min(n, Math.max(1, Math.round(lap)))}/${n}` }

/** A time as "1:02.35" (over a minute) or "42.35". */
export function formatTime(seconds: number): string {
  const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
  const whole = Math.floor(s * 100 + 1e-6) // hundredths, truncated: a clock never runs ahead of the car
  const h = whole % 100, secs = Math.floor(whole / 100) % 60, mins = Math.floor(whole / 6000)
  const two = (n: number) => String(n).padStart(2, '0')
  return mins > 0 ? `${mins}:${two(secs)}.${two(h)}` : `${secs}.${two(h)}`
}

/** The split delta: "-0.42" and green while ahead, "+1.07" and red while behind, "0.00" and neutral on level terms; null (no split yet) gives "--". */
export function formatDelta(delta: number | null): { text: string; tone: DeltaTone } {
  if (delta === null || !Number.isFinite(delta)) return { text: '--', tone: 'even' }
  if (Math.abs(delta) < DELTA_EVEN) return { text: '0.00', tone: 'even' }
  const a = Math.abs(delta)
  const body = a >= 60 ? formatTime(a) : a.toFixed(2)
  return delta < 0 ? { text: `-${body}`, tone: 'ahead' } : { text: `+${body}`, tone: 'behind' }
}

/** A distance to the checkpoint in the unit the speedometer uses: metres and kilometres, or feet and miles. */
export function formatDistance(metres: number, unit: SpeedUnit): string {
  const m = Math.max(0, Number.isFinite(metres) ? metres : 0)
  if (unit === 'mph') {
    if (m < 0.1 * MILE) return `${Math.round((m * FEET) / 10) * 10} ft`
    return `${(m / MILE).toFixed(1)} mi`
  }
  if (m < 1000) return `${m < 100 ? Math.round(m) : Math.round(m / 10) * 10} m`
  return `${(m / 1000).toFixed(1)} km`
}

/**
 * Which way the next checkpoint is from the car (radians off its nose, positive to the right) and how far. World metres,
 * x east and z south; `yaw` is the car's heading, clockwise from north (-z), as the camera and minimap use it.
 */
export function checkpointGuide(car: { x: number; z: number; yaw: number }, target: { x: number; z: number }): { bearing: number; distance: number } {
  const dx = target.x - car.x, dz = target.z - car.z
  let bearing = Math.atan2(dx, -dz) - car.yaw
  bearing = Math.atan2(Math.sin(bearing), Math.cos(bearing))
  return { bearing, distance: Math.hypot(dx, dz) }
}

/** What the countdown overlay says: 3, 2, 1 on the grid, GO! for `GO_HOLD` after the start, then nothing. */
export function countdownLabel(state: Pick<RaceHudState, 'phase' | 'countdown' | 'raceTime'>): string | null {
  if (state.phase === 'grid') return state.countdown > 0 ? String(Math.min(3, Math.max(1, Math.ceil(state.countdown)))) : 'GO!'
  if (state.phase === 'racing' && state.raceTime >= 0 && state.raceTime < GO_HOLD) return 'GO!'
  return null
}

export interface HudView {
  position: string
  lap: string
  /** The place is shown only with someone to be placed against (more than one racer). */
  showPosition: boolean
  /** The lap is shown only on a circuit. */
  showLap: boolean
  /** The split plate is shown only once there is a delta to read: with no best run to compare against it would say "--" all race. */
  showSplit: boolean
  speed: string
  unit: string
  showSpeedo: boolean
  /** 0 to 1. */
  rpm: number
  redline: boolean
  /** Each pip: 0 empty, 1 full, between for the one filling. */
  pips: number[]
  nitroActive: boolean
  ability: { name: string; charge: number; ready: boolean; active: boolean }
  delta: { text: string; tone: DeltaTone }
  heat: { visible: boolean; name: string; status: HeatStatus; level: number }
  checkpoint: { visible: boolean; text: string; bearing: number; onCourse: boolean }
  countdown: string | null
  /** Whether the race plates (everything but the countdown) are shown: not before the grid's last second, and not under the finish card. */
  racing: boolean
  finished: boolean
}

/** The whole of what the HUD says for a state. Pure: every number is clamped, so a bad frame cannot put NaN on the screen. */
export function deriveHud(s: RaceHudState): HudView {
  const rpm = clamp(s.rpm, 0, 1)
  const nitro = clamp(s.nitro, 0, NITRO_PIPS)
  const pips = Array.from({ length: NITRO_PIPS }, (_, i) => clamp(nitro - i, 0, 1))
  const charge = clamp(s.ability.charge, 0, 1)
  const heatLevel = clamp(s.heat.level, 0, 1)
  const cp = s.checkpoint && Number.isFinite(s.checkpoint.distance) ? s.checkpoint : null
  const bearing = cp ? clamp(Math.atan2(Math.sin(cp.bearing), Math.cos(cp.bearing)), -Math.PI, Math.PI) : 0
  return {
    position: formatPosition(s.position, s.racers),
    lap: formatLap(s.lap, s.laps),
    showPosition: s.racers > 1,
    showLap: s.circuit,
    showSplit: s.splitDelta !== null && Number.isFinite(s.splitDelta),
    speed: formatSpeed(s.speed, s.unit),
    unit: unitLabel(s.unit),
    showSpeedo: s.showSpeedo !== false,
    rpm,
    redline: rpm >= REDLINE,
    pips,
    nitroActive: s.nitroActive,
    ability: { name: ABILITY_NAMES[s.ability.kind], charge, ready: charge >= 1 && !s.ability.active, active: s.ability.active },
    delta: formatDelta(s.splitDelta),
    heat: { visible: s.heat.status !== 'clear', name: s.heat.status === 'clear' ? '' : HEAT_NAMES[s.heat.status], status: s.heat.status, level: heatLevel },
    checkpoint: { visible: cp !== null && s.phase === 'racing', text: cp ? formatDistance(cp.distance, s.unit) : '', bearing, onCourse: Math.abs(bearing) <= ON_COURSE },
    countdown: countdownLabel(s),
    racing: s.phase === 'racing',
    finished: s.phase === 'finished',
  }
}

/**
 * What the finish card says for a result: "1st of 6" (or "Finished" when racing alone: a place among one says
 * nothing), the total as a time, the best lap as one too (on a circuit only: `circuit`, which the caller knows from the
 * race, else a best lap there is), cops wrecked as a count.
 */
export function deriveFinish(r: FinishResult, circuit = r.bestLap !== null) {
  const n = Math.max(1, Math.round(r.position)), tens = n % 100
  const suffix = tens >= 11 && tens <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'
  const solo = Math.round(r.racers) <= 1
  return {
    place: solo ? 'Finished' : `${n}${suffix}`,
    of: solo ? '' : `of ${Math.max(1, Math.round(r.racers))}`,
    podium: !solo && n <= 3,
    total: formatTime(r.totalTime),
    /** A best lap is a circuit's: a sprint runs once, so it has none to show. */
    showBestLap: circuit,
    bestLap: r.bestLap === null ? '--' : formatTime(r.bestLap),
    cops: String(Math.max(0, Math.round(r.copsWrecked))),
  }
}

/** The finish card's key for a keyboard event's `code`: R retry, N next race, F free roam. */
export function finishActionForKey(code: string): FinishAction | null {
  for (const action of Object.keys(FINISH_KEYS) as FinishAction[]) if (FINISH_KEYS[action] === code) return action
  return null
}

// ── the DOM ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export const RACE_STYLE_ID = 'race-ui-style'
export const RACE_STYLE = /* css */ `
.race-hud, .race-hud * { box-sizing: border-box; }
.race-hud {
  --race-go: #4cff9a; --race-behind: #ff5a4d; --race-nitro: #38d0ff; --race-heat-a: #ff4d5e; --race-heat-b: #4d8dff; --race-gold: #ffd25a;
  position: absolute; inset: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px);
  pointer-events: none; color: var(--vx-ink, #f0f4fa); font: 600 14px/1.1 var(--vx-font, system-ui, sans-serif); font-variant-numeric: tabular-nums;
  user-select: none; -webkit-user-select: none;
}
.race-hud[hidden] { display: none; }
.race-hud [hidden] { display: none !important; } /* a part put away stays away, whatever display its class gives it */
.race-hud .plate { position: absolute; padding: 8px 12px; }
.race-hud .plate[hidden] { display: none; }
.race-hud .cap { display: block; font-size: 10px; letter-spacing: 0.16em; color: var(--vx-ink-quiet, #9eb0ca); }
.race-hud .big { font-size: 28px; font-weight: 800; letter-spacing: 0.02em; }
.race-hud .left { position: absolute; top: 14px; left: 14px; display: flex; flex-direction: column; align-items: flex-start; gap: 16px; }
.race-hud .left > .plate { position: relative; }
.race-hud .where { display: flex; gap: 18px; }
.race-hud .where .big { display: block; }
.race-hud .guide { top: 14px; left: 50%; translate: -50% 0; display: flex; align-items: center; gap: 10px; min-inline-size: 118px; justify-content: center; }
.race-hud .chevron { inline-size: 26px; block-size: 26px; color: var(--race-nitro); rotate: calc(var(--bearing, 0) * 1rad); transition: rotate 90ms linear; filter: drop-shadow(0 0 6px currentColor); }
.race-hud .guide[data-on-course="true"] .chevron { color: var(--race-go); }
.race-hud .guide .dist { font-size: 20px; font-weight: 700; }
/* The hints of walking (the Make bar, the held tool's key, the tool and walk keys of the realm's corner) stand where the speed
   plate stands, and a player put on foot by a wreck would see them drawn under it: none is shown while a race is up
   (the Make bar is, once opened, and the realm's Settings gear and Radio are). */
html.racing :is(#ask:not(.open), #realm .held, #realm .act :is(.walks, .toolkey)) { display: none !important; }
.race-hud .heat { top: 14px; right: 14px; inline-size: 190px; }
.race-hud .heat .vx-badge { display: flex; margin-block-end: 6px; }
.race-hud .heat .name { font-size: 13px; font-weight: 800; letter-spacing: 0.16em; }
.race-hud .heat .bar { display: block; block-size: 8px; border-radius: 2px; background: var(--vx-floor, #111620); overflow: hidden; }
.race-hud .heat .fill { display: block; block-size: 100%; inline-size: calc(var(--level, 0) * 100%); background: linear-gradient(90deg, var(--race-heat-b), var(--race-heat-a)); }
.race-hud .heat[data-status="evading"] .name { color: var(--race-heat-a); }
.race-hud .heat[data-status="busted"] .name { color: var(--race-behind); animation: race-flash 0.28s steps(2) infinite; }
.race-hud .heat[data-status="cooldown"] .name { color: var(--race-heat-b); }
.race-hud .heat[data-status="cooldown"] .fill { background: var(--race-heat-b); }
.race-hud .split { min-inline-size: 104px; text-align: center; }
.race-hud .split .big { font-size: 24px; }
.race-hud .split[data-tone="ahead"] .big { color: var(--race-go); }
.race-hud .split[data-tone="behind"] .big { color: var(--race-behind); }
.race-hud .split[data-tone="even"] .big { color: var(--vx-ink-quiet, #9eb0ca); }
.race-hud .drive { bottom: 18px; right: 14px; display: grid; grid-template-columns: auto auto; gap: 8px 14px; align-items: end; }
/* The lit look draws a card one shoulder (its transparent top border, voxelmorphism.css) below its box: the drive plate
   stands that much higher, so its solid ends on the corner map's line and not past the picture's bottom edge. */
[data-vx-look="lit"] .race-hud .drive { margin-block-end: calc(var(--vx) * 7); }
@media (max-width: 600px) { [data-vx-look="lit"] .race-hud .drive { margin-block-end: calc(var(--vx) * 4); } }
.race-hud .speedo { grid-column: 1; text-align: right; }
.race-hud .speedo .big { font-size: 44px; line-height: 1; }
.race-hud .rpm { display: block; block-size: 6px; margin-block-start: 6px; border-radius: 2px; background: var(--vx-floor, #111620); overflow: hidden; }
.race-hud .rpm .fill { display: block; block-size: 100%; inline-size: calc(var(--rpm, 0) * 100%); background: var(--race-go); }
.race-hud .rpm[data-redline="true"] .fill { background: var(--race-behind); animation: race-flash 0.12s steps(2) infinite; }
.race-hud .ability { grid-column: 2; grid-row: 1 / span 2; position: relative; inline-size: 64px; block-size: 64px; display: grid; place-items: center; }
.race-hud .ability svg { position: absolute; inset: 0; rotate: -90deg; }
.race-hud .ability .track { stroke: var(--vx-floor, #111620); }
.race-hud .ability .arc { stroke: var(--vx-enamel-top, #4b79ff); stroke-linecap: butt; transition: stroke-dashoffset 90ms linear; }
.race-hud .ability[data-ready="true"] .arc { stroke: var(--race-go); }
.race-hud .ability[data-active="true"] .arc { stroke: var(--race-gold); }
.race-hud .ability[data-ready="true"] { filter: drop-shadow(0 0 8px var(--race-go)); }
.race-hud .ability .name { position: relative; font-size: 11px; font-weight: 800; letter-spacing: 0.12em; }
.race-hud .nitro { grid-column: 1; display: flex; gap: 6px; justify-content: flex-end; }
.race-hud .pip { inline-size: 26px; block-size: 10px; border-radius: 2px; background: var(--vx-floor, #111620); overflow: hidden; border: 1px solid color-mix(in srgb, var(--vx-steel, #4e5d75) 60%, transparent); }
.race-hud .pip i { display: block; block-size: 100%; inline-size: calc(var(--fill, 0) * 100%); background: var(--race-nitro); }
.race-hud .nitro[data-active="true"] .pip i { background: #fff; box-shadow: 0 0 8px var(--race-nitro); }
.race-hud .countdown { position: absolute; inset-inline: 0; top: 18%; text-align: center; font-size: clamp(72px, 16vmin, 160px); font-weight: 900; letter-spacing: 0.04em;
  text-shadow: 0 4px 0 rgba(0, 0, 0, 0.45), 0 0 30px rgba(56, 208, 255, 0.55); animation: race-pop 0.9s ease-out; }
.race-hud .countdown[data-go="true"] { color: var(--race-go); text-shadow: 0 4px 0 rgba(0, 0, 0, 0.45), 0 0 34px rgba(76, 255, 154, 0.7); }
.race-hud .countdown[hidden] { display: none; }
.race-hud .finish { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: auto;
  /* Darker where the card stands, lighter at the edges: a notice at the top ("A new best time.") and the corner map stay readable. */
  background: radial-gradient(ellipse 70% 80% at 50% 52%, rgba(8, 10, 16, 0.62), rgba(8, 10, 16, 0.3)); }
.race-hud .finish[hidden] { display: none; }
.race-hud .finish .card { inline-size: min(500px, calc(100vw - 32px)); padding: 22px 24px 6px; display: grid; gap: 14px; position: relative; translate: 0 -10px; } /* (relative, not static: the kit's solid is laid out against its card, and against the HUD's corner when the card is static) */
.race-hud .finish .place { font-size: 56px; font-weight: 900; line-height: 1; }
.race-hud .finish[data-podium="true"] .place { color: var(--race-gold); }
.race-hud .finish dl { display: grid; grid-template-columns: 1fr auto; gap: 6px 18px; margin: 0; }
.race-hud .finish dt { color: var(--vx-ink-quiet, #9eb0ca); font-weight: 600; }
.race-hud .finish dd { margin: 0; font-weight: 800; text-align: right; }
.race-menu .hint { margin: 0; color: var(--vx-ink-quiet, #9eb0ca); font-size: 12px; font-weight: 500; display: flex; flex-wrap: wrap; gap: 6px 20px; align-items: center; }
.race-hud .finish .actions { display: grid; grid-template-columns: repeat(auto-fit, minmax(128px, 1fr)); gap: 10px; }
.race-hud .finish .actions .vx-button { min-inline-size: 0; min-block-size: 44px; padding-inline: 10px; }
.race-hud .finish .actions .vx-label { display: inline-flex; align-items: center; gap: 8px; }
.race-hud .finish .actions .vx-kbd { --vx: 2px; min-inline-size: 20px; min-block-size: 20px; padding: 0 5px; font: 600 11px/1 var(--vx-mono); color: #f4f7fc; }
@keyframes race-flash { 50% { opacity: 0.45; } }
@keyframes race-pop { from { scale: 1.5; opacity: 0; } 20% { opacity: 1; } to { scale: 1; } }
@media (prefers-reduced-motion: reduce) { .race-hud * { animation: none !important; transition: none !important; } }
@media (max-width: 640px) {
  .race-hud .big { font-size: 22px; }
  .race-hud .speedo .big { font-size: 34px; }
  .race-hud .heat { inline-size: 150px; top: 64px; }
}
.race-menu .vx-dialog-body { display: grid; gap: 14px; }
.race-menu .row { display: grid; gap: 6px; border: 0; padding: 0; margin: 0; min-inline-size: 0; }
.race-menu legend { padding: 0; color: var(--vx-ink-quiet, #9eb0ca); font-size: 11px; letter-spacing: 0.16em; text-transform: uppercase; }
.race-menu .vx-toggle-group { display: flex; flex-wrap: wrap; gap: 6px; }
.race-menu .note { color: var(--vx-ink-quiet, #9eb0ca); font-size: 12px; margin: 0; }
.race-menu footer { display: flex; gap: 10px; justify-content: flex-end; }
`

const styled = new WeakSet<object>()
/** Puts the race look into the page once: the HUD's and the menu's (`document.head`). */
export function ensureRaceStyle(doc: Document): void {
  if (styled.has(doc)) return
  styled.add(doc)
  const style = doc.createElement('style')
  style.id = RACE_STYLE_ID
  style.textContent = RACE_STYLE
  doc.head.append(style)
}

/** A line of key names and what each does, as the kit sets them: `<span><kbd class="vx-kbd">R</kbd> Retry</span>` each, spaced apart so no name runs into the next key. */
export function keyHint(doc: Document, parent: Element, pairs: readonly (readonly [string, string])[]): HTMLElement {
  const line = doc.createElement('p')
  line.className = 'hint'
  for (const [key, what] of pairs) {
    const pair = doc.createElement('span')
    const k = doc.createElement('kbd')
    k.className = 'vx-kbd'
    k.textContent = key
    pair.append(k, doc.createTextNode(` ${what}`))
    line.append(pair)
  }
  parent.append(line)
  return line as HTMLElement
}

type Kit = { adopt(root?: Element): void }
export interface RaceHudOptions {
  /** Where the HUD goes: the engine's `hud.panel('race')`, or any positioned element over the picture. */
  mount: HTMLElement
  /** The finish card's keys' action: a button press or its key (R, N, F). */
  onAction?: (action: FinishAction) => void
  /** The kit, to give the finish card's keys their voxels. Without it they are the kit's plain keys. */
  kit?: Kit
  /** For a page that is not `document`: tests, a popped-out window. */
  document?: Document
}

export interface RaceHud {
  readonly root: HTMLElement
  /** Once a frame (or whenever the race changes): shows what the state says. */
  update(state: RaceHudState): void
  /** Shows the finish card over the race. `update` with a 'racing' or 'grid' phase takes it away (a retry). */
  finish(result: FinishResult): void
  /** A key pressed while the finish card is up: true if it was its key (R, N, F) and the action was made. */
  handleKey(code: string): boolean
  /** What the HUD last showed. */
  readonly view: HudView | null
  destroy(): void
}

const SVG = 'http://www.w3.org/2000/svg'

/** Builds the HUD in `mount` and returns its handle. */
export function raceHud(options: RaceHudOptions): RaceHud {
  const doc = options.document ?? document
  ensureRaceStyle(doc)
  const el = (tag: string, cls = '', text?: string, parent?: Element) => {
    const e = doc.createElement(tag)
    if (cls) e.className = cls
    if (text !== undefined) e.textContent = text
    parent?.append(e)
    return e as HTMLElement
  }
  const root = el('div', 'race-hud')
  root.setAttribute('role', 'region')
  root.setAttribute('aria-label', 'Race')
  root.hidden = true

  // Position and Lap, then the split under them: one column in the top left, so neither is laid over the other.
  const left = el('div', 'left', '', root)
  const where = el('div', 'plate vx-card where', '', left)
  const posBox = el('div', '', '', where), lapBox = el('div', '', '', where)
  el('span', 'cap', 'POSITION', posBox); const position = el('span', 'big', '1/1', posBox)
  el('span', 'cap', 'LAP', lapBox); const lap = el('span', 'big', '1/1', lapBox)

  const guide = el('div', 'plate vx-card guide', '', root)
  guide.setAttribute('data-hud-clear', '') // a notice (hud.ts) stands under this plate and not behind it
  guide.setAttribute('aria-label', 'Next checkpoint')
  const chev = doc.createElementNS(SVG, 'svg')
  chev.setAttribute('class', 'chevron'); chev.setAttribute('viewBox', '0 0 24 24'); chev.setAttribute('aria-hidden', 'true')
  const chevPath = doc.createElementNS(SVG, 'path')
  chevPath.setAttribute('d', 'M12 3l8 10h-5v8H9v-8H4z'); chevPath.setAttribute('fill', 'currentColor')
  chev.append(chevPath); guide.append(chev)
  const dist = el('span', 'dist', '', guide)

  const heat = el('div', 'plate vx-card heat', '', root)
  heat.setAttribute('role', 'status')
  const heatBadge = el('span', 'vx-badge', '', heat), heatLamp = el('span', 'vx-lamp', '', heatBadge), heatName = el('span', 'name', '', heatBadge), heatBar = el('span', 'bar', '', heat), heatFill = el('span', 'fill', '', heatBar)

  const split = el('div', 'plate vx-card split', '', left)
  el('span', 'cap', 'SPLIT', split); const delta = el('span', 'big', '--', split)

  const drive = el('div', 'plate vx-card drive', '', root)
  const speedo = el('div', 'speedo', '', drive)
  const speed = el('span', 'big', '0', speedo), unit = el('span', 'cap', 'KM/H', speedo)
  const rpmBar = el('span', 'rpm', '', speedo), rpmFill = el('span', 'fill', '', rpmBar)
  const nitro = el('div', 'nitro', '', drive)
  const pips = Array.from({ length: NITRO_PIPS }, () => { const p = el('span', 'pip', '', nitro); return el('i', '', '', p) })
  const ability = el('div', 'ability', '', drive)
  const ring = doc.createElementNS(SVG, 'svg')
  ring.setAttribute('viewBox', '0 0 64 64'); ring.setAttribute('aria-hidden', 'true')
  const mk = (cls: string) => { const c = doc.createElementNS(SVG, 'circle'); c.setAttribute('class', cls); c.setAttribute('cx', '32'); c.setAttribute('cy', '32'); c.setAttribute('r', '27'); c.setAttribute('fill', 'none'); c.setAttribute('stroke-width', '6'); c.setAttribute('pathLength', '100'); return c }
  const track = mk('track'), arc = mk('arc')
  arc.setAttribute('stroke-dasharray', '100')
  ring.append(track, arc); ability.append(ring)
  const abilityName = el('span', 'name', 'ZONE', ability)

  for (const plate of [where, guide, heat, split, drive]) plate.hidden = true // until a state says what to show

  const countdown = el('div', 'countdown', '', root)
  countdown.hidden = true
  countdown.setAttribute('aria-live', 'assertive')

  const finishLayer = el('div', 'finish', '', root)
  finishLayer.hidden = true
  const card = el('div', 'plate vx-card card', '', finishLayer)
  card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', 'Race finished')
  const place = el('div', 'place', '', card), placeOf = el('span', 'cap', '', card)
  const stats = el('dl', '', '', card)
  const stat = (name: string) => { const term = el('dt', '', name, stats); return { term, value: el('dd', '', '', stats) } }
  const total = stat('Total time').value, bestRow = stat('Best lap'), best = bestRow.value, cops = stat('Cops wrecked').value
  const actions = el('div', 'actions', '', card)
  // Each key is named once, by the cap inside its button: "R Retry". Nothing is written under the buttons.
  const finishButton = (action: FinishAction, words: string) => {
    const b = el('button', 'vx-button', '', actions)
    const k = doc.createElement('kbd'); k.className = 'vx-kbd'; k.textContent = FINISH_KEYS[action].replace('Key', '')
    b.append(k, el('span', 'name', words))
    return b
  }
  const buttons: Record<FinishAction, HTMLElement> = { retry: finishButton('retry', 'Retry'), next: finishButton('next', 'Next Race'), free: finishButton('free', 'Free Roam') }
  const fire = (action: FinishAction) => options.onAction?.(action)
  for (const action of Object.keys(buttons) as FinishAction[]) {
    const b = buttons[action]
    b.setAttribute('type', 'button')
    b.setAttribute('data-action', action)
    b.setAttribute('aria-keyshortcuts', FINISH_KEYS[action].replace('Key', ''))
    b.addEventListener('click', () => fire(action))
  }
  const share = el('button', 'vx-button', 'Share time', actions)
  share.setAttribute('type', 'button')
  share.addEventListener('click', async () => {
    if (!result?.course) return
    const url = new URL('/', location.href)
    url.searchParams.set('race', result.course.id)
    const times = deriveFinish(result, last?.showLap)
    const text = `${result.course.name} · ${times.total}${times.showBestLap ? ' · Best lap ' + times.bestLap : ''}`
    const outcome = await shareGame({ title: 'Voxels.World', text, url: url.href })
    if (outcome !== 'fallback') return
    try {
      await navigator.clipboard.writeText(text + ' ' + url.href)
      share.textContent = 'Time copied'
    } catch { share.textContent = 'Copy unavailable' }
  })
  buttons.retry.setAttribute('data-vx-kind', 'main')

  options.mount.append(root)
  mark(HUD_REFLOW)
  options.kit?.adopt(root)

  // Only what changed is written: the DOM is touched at the rate the numbers change, not at the frame rate.
  const shown = new Map<string, string>()
  const put = (key: string, value: string, write: (v: string) => void) => { if (shown.get(key) !== value) { shown.set(key, value); write(value) } }
  const attr = (key: string, node: Element, name: string, value: string | number | boolean) => put(key, String(value), (v) => node.setAttribute(name, v))
  const text = (key: string, node: Element, value: string) => put(key, value, (v) => { node.textContent = v })
  const css = (key: string, node: HTMLElement, name: string, value: number) => put(key, value.toFixed(3), (v) => node.style.setProperty(name, v))
  /** A part shown or put away: the one place the HUD's layout changes after it is built (the frame-pace probe's HUD_REFLOW). */
  const vis = (key: string, node: HTMLElement, show: boolean) => put(key, String(show), () => { node.hidden = !show; mark(HUD_REFLOW) })

  let last: HudView | null = null
  let result: FinishResult | null = null

  /** The race's plates and the count, put away: under the finish card nothing of the race that is over is still read. */
  function putAwayPlates() {
    for (const [key, node] of [['split', split], ['drive', drive], ['where', where], ['heat', heat], ['guide', guide], ['countdown', countdown]] as const) vis(`vis:${key}`, node, false)
  }

  function paint(view: HudView) {
    root.hidden = false
    const plates = view.racing
    vis('vis:split', split, plates && view.showSplit)
    vis('vis:drive', drive, plates)
    vis('vis:speedo', speedo, view.showSpeedo)
    const showWhere = plates && (view.showPosition || view.showLap)
    vis('vis:where', where, showWhere)
    vis('vis:pos', posBox, view.showPosition)
    vis('vis:lap', lapBox, view.showLap)
    text('position', position, view.position)
    text('lap', lap, view.lap)
    text('speed', speed, view.speed)
    text('unit', unit, view.unit)
    css('rpm', rpmBar, '--rpm', view.rpm)
    attr('rpm-red', rpmBar, 'data-redline', view.redline)
    view.pips.forEach((fill, i) => css(`pip${i}`, pips[i], '--fill', fill))
    attr('nitro-on', nitro, 'data-active', view.nitroActive)
    attr('ability-ready', ability, 'data-ready', view.ability.ready)
    attr('ability-active', ability, 'data-active', view.ability.active)
    text('ability-name', abilityName, view.ability.name)
    attr('ability-gap', arc, 'stroke-dashoffset', (100 - view.ability.charge * 100).toFixed(1))
    attr('ability-label', ability, 'aria-label', `${view.ability.name} ${Math.round(view.ability.charge * 100)} percent`)
    text('delta', delta, view.delta.text)
    attr('delta-tone', split, 'data-tone', view.delta.tone)
    vis('vis:heat', heat, plates && view.heat.visible)
    text('heat-name', heatName, view.heat.name)
    attr('heat-status', heat, 'data-status', view.heat.status)
    attr('heat-lamp', heatLamp, 'data-vx-light', HEAT_LIGHTS[view.heat.status])
    css('heat-level', heatFill, '--level', view.heat.level)
    vis('vis:guide', guide, view.checkpoint.visible)
    text('dist', dist, view.checkpoint.text)
    css('bearing', chev as unknown as HTMLElement, '--bearing', view.checkpoint.bearing)
    attr('on-course', guide, 'data-on-course', view.checkpoint.onCourse)
    vis('vis:countdown', countdown, view.countdown !== null)
    if (view.countdown !== null) { text('countdown', countdown, view.countdown); attr('go', countdown, 'data-go', view.countdown === 'GO!') }
    vis('vis:finish', finishLayer, view.finished && result !== null)
  }

  return {
    root,
    get view() { return last },
    update(state) {
      if (state.phase !== 'finished') result = null
      last = deriveHud(state)
      paint(last)
    },
    finish(r) {
      result = r
      share.hidden = !r.course
      share.textContent = 'Share time'
      root.hidden = false
      const f = deriveFinish(r, last?.showLap)
      putAwayPlates() // (the race stops calling `update` at the line: its last frame's plates, the "12 m" arrow among them, would stay)
      text('place', place, f.place)
      text('place-of', placeOf, f.of)
      vis('vis:place-of', placeOf, f.of !== '')
      attr('podium', finishLayer, 'data-podium', f.podium)
      text('total', total, f.total)
      text('best', best, f.bestLap)
      vis('vis:best', bestRow.term, f.showBestLap); vis('vis:best-value', best, f.showBestLap)
      text('cops', cops, f.cops)
      vis('vis:finish', finishLayer, true)
      if (last) last = { ...last, finished: true, racing: false }
    },
    handleKey(code) {
      if (finishLayer.hidden) return false
      const action = finishActionForKey(code)
      if (!action) return false
      fire(action)
      return true
    },
    destroy() { root.remove(); mark(HUD_REFLOW) },
  }
}
