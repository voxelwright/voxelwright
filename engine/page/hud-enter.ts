// Getting into a vehicle (#1277). One rule says when it may be offered, and one place shows the offer:
// by touch a steering-wheel key in the thumb cluster at the bottom right, there only while it can be used; at a desk or
// with a pad nothing but F or Triangle, and a small line at the top left until the player has done it once.
// The same line names the phone's key until the phone has been opened once (#2061), when no vehicle has it.
// No label floats over the car. living.ts offers the vehicles that are awake, street.ts the parked and stopped ones.
// The key works beside a vehicle whichever way the player looks (#3331): the one faced comes first, and one that is not
// faced gives way to whatever else the same key does just then. The line and the touch key are there for less: once the
// player has stopped or slowed down by it, and not while it is behind them.
import { actions } from './actions.ts'
import { save } from './save.ts'

/** On foot: how far the player may stand from a vehicle's body (cells, ten to a metre). */
export const ENTER_REACH = 20
/** ... how far above or below it ... */
export const ENTER_DROP = 25
/** Up to 60 degrees from straight ahead it is faced, and from 120 on it is behind them (cosines). */
const FACED = 0.5, BEHIND = -0.5
/** ... with five degrees more to leave either than to come to it: a hand that shakes at the edge changes nothing. */
const FACED_UNTIL = 0.42, BEHIND_UNTIL = -0.42
/** Slower than this somebody has come to a vehicle, and is not on their way past it (cells a second). A walk is 15. */
const STOPPED = 12

/** A vehicle seen from above: its middle (cells), its front (a unit vector in x and z), and half its length and width. */
export interface Footprint { x: number; y: number; z: number; fx: number; fz: number; halfLong: number; halfWide: number }

/** Looking straight past one vehicle to another counts as this much further from the first (cells): between two cars, the one faced is meant. */
const PAST = 60
/** Where a vehicle is from somebody on foot: ahead of them, at their side, or behind them. */
export type Bearing = 'ahead' | 'beside' | 'behind'
/** How far off the vehicle last asked about is (cells), and the cosine of how far from straight ahead. */
let gap = 0, faced = 1
/** Measures `car` from `from`. Ahead is its nearest part or its middle, whichever is more so. */
function measure(from: readonly number[], lookX: number, lookZ: number, car: Footprint): void {
  const dx = from[0] - car.x, dz = from[2] - car.z
  const along = dx * car.fx + dz * car.fz, across = dz * car.fx - dx * car.fz
  const a = Math.max(-car.halfLong, Math.min(car.halfLong, along)), b = Math.max(-car.halfWide, Math.min(car.halfWide, across))
  gap = Math.hypot(along - a, across - b)
  const look = Math.hypot(lookX, lookZ) || 1
  const ahead = (x: number, z: number) => {
    const far = Math.hypot(x, z)
    return far < 1 ? 1 : (x * lookX + z * lookZ) / (far * look)
  }
  faced = Math.max(ahead(car.x + car.fx * a - car.fz * b - from[0], car.z + car.fz * a + car.fx * b - from[2]), ahead(-dx, -dz))
}
/**
 * How good a vehicle is to get into from `from`, the least first, or null where the player may not get in: more than two
 * metres from its body, or on another floor. It is the distance to its body (cells), and more the further from straight
 * ahead it is: which way they look says which of two is meant, not whether they may (#3331).
 */
export function enterRank(from: readonly number[], lookX: number, lookZ: number, car: Footprint): number | null {
  if (Math.abs(car.y - from[1]) > ENTER_DROP) return null
  measure(from, lookX, lookZ, car)
  return gap > ENTER_REACH ? null : gap + (1 - faced) * PAST
}
/** Where a vehicle is from somebody who looks along `lookX`, `lookZ`; `was` is where it was last. */
export function enterBearing(from: readonly number[], lookX: number, lookZ: number, car: Footprint, was?: Bearing): Bearing {
  measure(from, lookX, lookZ, car)
  return faced <= (was === 'behind' ? BEHIND_UNTIL : BEHIND) ? 'behind' : faced >= (was === 'ahead' ? FACED_UNTIL : FACED) ? 'ahead' : 'beside'
}

/** Faster than this from one frame to the next, and not the frame before, somebody was carried there (cells a second). */
const CARRIED = 100
let paceX = NaN, paceZ = NaN, pace = 0, leapt = false
/**
 * Each frame, by the clock the player walks by and not the world's, which can stand still: where somebody on foot is, or
 * null when they are not (in a car, in a fall, in a menu). Not on foot, or set down somewhere, they stand still.
 */
export function stepFootPace(feet: readonly number[] | null, dt: number): void {
  if (!feet) { paceX = NaN; pace = 0; leapt = false; return }
  if (dt > 0 && paceX === paceX) {
    const now = Math.hypot(feet[0] - paceX, feet[2] - paceZ) / dt, carried = now > CARRIED && !leapt
    leapt = now > CARRIED
    pace = carried ? 0 : pace + (Math.min(CARRIED, now) - pace) * (1 - Math.exp(-dt / 0.12))
  }
  if (dt > 0 || paceX !== paceX) { paceX = feet[0]; paceZ = feet[2] }
}
/** Whether they have stopped or slowed down. */
export const footStopped = (): boolean => pace < STOPPED

/** Said where a vehicle drives by, whoever refuses it. */
export const TOO_FAST = 'Too fast to get in. Wait for it to slow down.'

/** What may be got into now: the word for it (`drive`, `fly`, `ride`), its name, and what getting in does. */
export interface EnterOffer {
  verb: string; name: string; enter(): void
  /** What it says instead of the verb and the name ("Get in beside Ada"): said every time, for it is never the same car twice (#2447). */ words?: string
  /** What the touch key does when it is held, where that is something else than a tap. */ hold?(): void
}
/** How long a thumb holds the key before it is a hold (ms). */
const HOLD_MS = 320

/** How an offered vehicle stands to the player now: its rank (`enterRank`), where it is, and whether they have stopped by it. */
export interface EnterStand { rank: number; bearing: Bearing; stopped: boolean }
type By = 'beside' | 'take'

const KEPT = 'vw.enteredVehicle.v1'
/** What is offered, how it stands, and whether it has been told of: once it has, it is told of for as long as it is the one. */
const offers = new Map<By, { offer: EnterOffer; rank: number; bearing: Bearing; told: boolean }>()
/** What else wants a key now, and which: the thing at hand that answers the key for things, the person who answers the enter key. */
const claims = new Map<symbol, () => string>()
/** Why the vehicle beside them cannot be got into, said after the key was pressed for it. */
let refusal = '', refusalTimer: ReturnType<typeof setTimeout> | undefined
/** How long that is said (ms). */
const REFUSAL_MS = 2500
let interaction: EnterOffer | null = null
const HAND = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V5a1.5 1.5 0 0 1 3 0v6-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v7-4a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-7 7c-3 0-5-1-7-4l-3-5c-1-2 1-3 2-2l3 3"/></svg>'

/** A nearby action shares the thumb slot with the wheel. A vehicle takes priority while it is faced. */
export function offerInteraction(label: string, act: () => void) {
  const offer = { verb: label.split(' ')[0], name: label, enter: act }
  interaction = offer
  show()
  return () => {
    if (interaction !== offer) return
    interaction = null
    show()
  }
}
/** On <html>: in a vehicle, behind the loading cover, or with something else open. */
export const KEY_LINE_AWAY = ':is(.riding, .first, .map-open, .drawer, .choosing, .phone-open, .mack-scene, [data-vx-modal-open="1"], [data-vx-studio-active="1"], [data-hud="quiet"].away, :has(#ask.open, #radio-picker[open], #realm.open, #realm .egg-line:not([hidden]), dialog[open], #loading:not(.done)))'
/** Whether the line may name the phone's key (offerPhone). A vehicle or a thing at hand takes the line before it. */
let phoneLine = false
let key: HTMLButtonElement | null = null, hint: HTMLElement | null = null, watching = false, done = false

const WHEEL = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9.2"/><circle cx="12" cy="12" r="2.4"/><path d="M2.9 11.2h6.7M14.4 11.2h6.7M12 14.4v6.7"/></svg>'

const CSS = `
.vw-enter-hint { position: fixed; z-index: 6; left: max(18px, env(safe-area-inset-left)); top: calc(max(18px, env(safe-area-inset-top)) + 50px); margin: 0; display: flex; align-items: center; gap: 8px; padding: 7px 12px 7px 8px; border-radius: 8px; background: rgba(12, 16, 24, 0.78); color: #f1f4f8; font: 600 13px/1.2 system-ui, sans-serif; pointer-events: none; }
.vw-enter-hint kbd { min-width: 22px; padding: 3px 6px; border-radius: 5px; background: #e9edf3; color: #10141c; font: 700 12px/1 system-ui, sans-serif; text-align: center; }
.vw-enter-hint[hidden], .vw-enter-hint kbd[hidden], .vw-enter-key[hidden], html.first :is(.vw-enter-hint, .vw-enter-key), html.map-open :is(.vw-enter-hint, .vw-enter-key) { display: none !important; }
@media (pointer: coarse) { .vw-enter-hint { top: calc(env(safe-area-inset-top, 0px) + 128px); left: calc(env(safe-area-inset-left, 0px) + 14px); } }
/* A page with no thumb cluster (play-hud.ts places the key in it): the key stands by itself at the bottom right. */
body > .vw-enter-key { position: fixed; z-index: 6; right: calc(env(safe-area-inset-right, 0px) + 80px); bottom: calc(env(safe-area-inset-bottom, 0px) + 14px); width: 56px; height: 56px; display: flex; flex-direction: column; align-items: center; justify-content: center; border-radius: 12px; border: 0; background: #2f5fd0; color: #fff; font: 600 10px/1 system-ui, sans-serif; touch-action: none; }
`

/** Whether the player has ever got into a vehicle. */
export const hasEntered = () => {
  if (done) return true
  try { return save.prefs.getItem(KEPT) === '1' } catch { return false }
}

/** Offers a vehicle to get into, or takes the offer back. Called when it changes, not every frame. Without `stand` it is the one in front of them. */
export function offerEnter(by: By, offer: EnterOffer | null, stand: EnterStand = { rank: 0, bearing: 'ahead', stopped: true }) {
  if (offer) { offers.set(by, { offer, rank: stand.rank, bearing: stand.bearing, told: stand.stopped && stand.bearing !== 'behind' }); endRefusal() }
  else if (!offers.delete(by)) return
  show()
}

/** How the vehicle offered stands now. Called every frame. */
export function standEnter(by: By, rank: number, bearing: Bearing, stopped: boolean) {
  const o = offers.get(by)
  if (!o) return
  const was = first(), told = bearing !== 'behind' && (o.told || stopped), changed = o.told !== told || o.bearing !== bearing
  o.rank = rank; o.bearing = bearing; o.told = told
  if (changed || first() !== was) show()
}

/** Which of the vehicles offered is meant: the one of the least rank. */
const first = (): By | null => {
  const a = offers.get('beside'), b = offers.get('take')
  return a && (!b || a.rank <= b.rank) ? 'beside' : b ? 'take' : null
}
/** Where the vehicle `by` offers was last, or undefined. */
export const enterSide = (by: By): Bearing | undefined => offers.get(by)?.bearing
/** The rank of what `by` offers, or null. */
export const enterStanding = (by: By): number | null => offers.get(by)?.rank ?? null
/** Whether the player faces the vehicle the enter key is for. */
export const enterFaced = (): boolean => { const by = first(); return !!by && offers.get(by)!.bearing === 'ahead' }
const claimed = (key: 'interact' | 'vehicle') => { for (const code of claims.values()) { const c = code(); if (c && actions.matches(key, c)) return true } return false }
/** The vehicle beside them that nobody can get into, and why. */
let barred: { why: string; bearing: Bearing } | null = null
/** Says so, each frame there is one; null when there is none. */
export function barEnter(why: string | null, bearing: Bearing = 'ahead') { barred = why ? { why, bearing } : null }
const onPad = () => typeof document !== 'undefined' && document.documentElement?.dataset?.input === 'pad'
/**
 * What the enter key is for now: a vehicle offered, the word that one cannot be got into, or nothing of this. The one
 * they face comes before all. One they do not face gives way to who they face, where that one answers the same key
 * (on a pad nobody does), and one behind them gives way to a word about one they face.
 */
export const enterUse = (): By | 'refused' | null => {
  const by = first()
  if (by && enterFaced()) return by
  if (!onPad() && claimed('vehicle')) return null
  return by && !(barred?.bearing === 'ahead' && offers.get(by)!.bearing === 'behind') ? by : barred ? 'refused' : null
}
/** Whether the enter key is for the vehicle `by` offers. */
export const entersBy = (by: By): boolean => enterUse() === by
/** The enter key pressed where it is for a vehicle nobody can get into: says why. False where it is for something else. */
export function answerBarred(): boolean {
  if (enterUse() !== 'refused') return false
  refuseEnter(barred!.why)
  return true
}
/** On a pad one button is both keys. True when it is the key for things: one is at hand, and no vehicle is faced. */
export const padYields = (): boolean => claimed('interact') && !enterFaced()

/** Something the player can use answers a key for as long as this is not called back: a vehicle they do not face gives way to it. `code` says which key, if it is not the one for things. */
export function claimKey(code: () => string = () => actions.codeOf('interact')): () => void {
  const claim = Symbol('claim')
  claims.set(claim, code)
  show()
  return () => { if (claims.delete(claim)) show() }
}

const endRefusal = () => { clearTimeout(refusalTimer); refusal = '' }
/** Says in the line's place why the vehicle beside them cannot be got into. Only for a press of the key. */
function refuseEnter(why: string) {
  endRefusal()
  refusal = why
  refusalTimer = setTimeout(() => { refusal = ''; show() }, REFUSAL_MS)
  ;(refusalTimer as { unref?(): void }).unref?.()
  show()
}

/** Names the phone's key on the same line, to who plays with a mouse and keys (#2061). phone.ts says when. */
export function offerPhone(on: boolean) {
  if (phoneLine === on) return
  phoneLine = on
  show()
}

/** Whether the line stands, for any of them: another one (play-hud/wheel-cue.ts) waits for it. */
export const keyLineShown = () => Boolean(hint && !hint.hidden)

/** Moves the key into the thumb cluster once there is one (play-hud.ts calls this: the cluster is built late). */
export function placeEnterKey() {
  if (key && !key.hidden) show()
}

/** The player has got into a vehicle: the desk's line is not said again. living.ts says so once the seat is theirs,
 * never on the press: a shared world can refuse it, and a car still waking may not arrive. */
export function enteredVehicle() {
  if (done) return
  done = true
  try { save.prefs.setItem(KEPT, '1') } catch { /* not kept: said again next visit */ }
  show()
}

/** The vehicle that is told of, by the line and the touch key. */
const toldOf = (): EnterOffer | null => {
  const by = first(), o = by && offers.get(by)
  if (!o || !o.told) return null
  // (By touch who they face has a button of their own, and only the thing at hand wants this one's place.)
  if (o.bearing !== 'ahead' && (interaction || (onPad() ? claimed('interact') : !matchMedia('(pointer: coarse)').matches && claimed('vehicle')))) return null
  return o.offer
}
const current = () => toldOf() ?? interaction

/** Down on an offer that has a hold: held long enough it is that, let go before it is the tap. */
function holdKey() {
  const offer = current()
  const done = (act?: () => void) => { clearTimeout(timer); removeEventListener('pointerup', up); removeEventListener('pointercancel', stop); if (current() === offer) act?.() }
  const up = () => done(() => offer?.enter()), stop = () => done(), timer = setTimeout(() => done(() => offer?.hold?.()), HOLD_MS)
  addEventListener('pointerup', up); addEventListener('pointercancel', stop)
}

function press() {
  current()?.enter()
}

function show() {
  // The offer is kept either way; it is drawn only in a browser (Node checks run living.ts over a stand-in document).
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined' || typeof matchMedia === 'undefined' || !document.body) return
  if (!watching) {
    watching = true
    const style = document.createElement('style')
    style.textContent = CSS
    document.head.append(style)
    // The line names the key of the device last used (input.ts sets it on <html>), and the key it is bound to now.
    new MutationObserver(show).observe(document.documentElement, { attributes: true, attributeFilter: ['data-input'] })
    actions.onChange(show)
  }
  const offer = current()
  const touch = matchMedia('(pointer: coarse)').matches
  const input = document.documentElement.dataset.input
  const pad = input === 'pad'
  const verb = offer ? offer.verb[0].toUpperCase() + offer.verb.slice(1) : ''
  const hand = offer === interaction
  const words = offer && hand ? offer.name : offer ? offer.words ?? `${verb} the ${offer.name}` : ''
  if (offer && touch) {
    if (!key) {
      key = document.createElement('button')
      key.type = 'button'
      key.className = 'vx-button drive vw-enter-key'
      key.dataset.vxKind = 'main'
      key.dataset.playKey = ''
      key.innerHTML = `${WHEEL}<span class="hud-lbl"></span>`
      // On the press, not the click: a phone makes no click for a second finger while the first is on the stick.
      key.addEventListener('pointerdown', (e) => { e.preventDefault(); if (current()?.hold) holdKey(); else press() })
      key.addEventListener('click', (e) => { if (e.detail === 0) press() })
    }
    const icon = hand ? 'hand' : 'wheel'
    if (key.dataset.icon !== icon) {
      key.dataset.icon = icon
      key.querySelector('svg')!.outerHTML = hand ? HAND : WHEEL
    }
    const home = document.querySelector('#realm .act') ?? document.body
    if (key.parentElement !== home) home.append(key)
    const label = key.querySelector('.hud-lbl')!
    if (label.textContent !== verb) label.textContent = verb
    key.setAttribute('aria-label', words)
    key.hidden = false
  } else if (key) key.hidden = true
  const showHint = hand ? input !== 'touch' && (!touch || !!input) : (!touch || pad) && (!!offer?.words || !hasEntered())
  const why = offer && showHint ? '' : refusal
  const phone = phoneLine && !why && !(offer && showHint) && !touch && !pad && input !== 'touch'
  if (offer && showHint || phone || why) {
    if (!hint) {
      hint = document.createElement('p')
      hint.className = 'vw-enter-hint'
      hint.setAttribute('role', 'status')
      hint.append(document.createElement('kbd'), document.createElement('span'))
    }
    const home = document.getElementById('over') ?? document.body
    if (hint.parentElement !== home) home.append(hint)
    hint.classList.toggle('to-phone', phone)
    ;(hint.firstElementChild as HTMLElement).hidden = !!why
    hint.firstElementChild!.textContent = phone ? actions.glyph('phone', 'keyboard') : hand ? actions.glyph('interact', pad ? 'pad' : 'keyboard')
      : pad ? '△ / Y' : actions.glyph('vehicle', 'keyboard')
    hint.lastElementChild!.textContent = why || (phone ? actions.spec('phone').label : words)
    hint.hidden = false
  } else if (hint) hint.hidden = true
}
