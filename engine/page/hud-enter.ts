// Getting into a vehicle (#1277). One rule says when it may be offered, and one place shows the offer:
// by touch a steering-wheel key in the thumb cluster at the bottom right, there only while it can be used; at a desk or
// with a pad nothing but F or Triangle, and a small line at the top left until the player has done it once.
// The same line names the phone's key until the phone has been opened once (#2061), when no vehicle has it.
// No label floats over the car. living.ts offers the vehicles that are awake, street.ts the parked and stopped ones.
import { actions } from './actions.ts'
import { save } from './save.ts'

/** On foot: how far the player may stand from a vehicle's body (cells, ten to a metre). */
export const ENTER_REACH = 20
/** ... how far above or below it ... */
export const ENTER_DROP = 25
/** ... and how far from straight ahead it may be: the cosine of 60 degrees. */
const LOOKING = 0.5

/** A vehicle seen from above: its middle (cells), its front (a unit vector in x and z), and half its length and width. */
export interface Footprint { x: number; y: number; z: number; fx: number; fz: number; halfLong: number; halfWide: number }

/** Looking straight past one vehicle to another counts as this much further from the first (cells): between two cars, the one faced is meant. */
const PAST = 60
/**
 * How good a vehicle is to get into from `from`, the least first, or null where the player may not get in: more than two
 * metres from its body, on another floor, or not looking at it. Looking is the nearest part of it, or its middle, being
 * ahead. It is the distance to its body (cells), and more the further from straight ahead it is.
 */
export function enterRank(from: readonly number[], lookX: number, lookZ: number, car: Footprint): number | null {
  if (Math.abs(car.y - from[1]) > ENTER_DROP) return null
  const dx = from[0] - car.x, dz = from[2] - car.z
  const along = dx * car.fx + dz * car.fz, across = dz * car.fx - dx * car.fz
  const a = Math.max(-car.halfLong, Math.min(car.halfLong, along)), b = Math.max(-car.halfWide, Math.min(car.halfWide, across))
  const gap = Math.hypot(along - a, across - b)
  if (gap > ENTER_REACH) return null
  const look = Math.hypot(lookX, lookZ) || 1
  const ahead = (x: number, z: number) => {
    const far = Math.hypot(x, z)
    return far < 1 ? 1 : (x * lookX + z * lookZ) / (far * look)
  }
  const faced = Math.max(ahead(car.x + car.fx * a - car.fz * b - from[0], car.z + car.fz * a + car.fx * b - from[2]), ahead(-dx, -dz))
  return faced >= LOOKING ? gap + (1 - faced) * PAST : null
}

/** What may be got into now: the word for it (`drive`, `fly`, `ride`), its name, and what getting in does. */
export interface EnterOffer {
  verb: string; name: string; enter(): void
  /** What it says instead of the verb and the name ("Get in beside Ada"): said every time, for it is never the same car twice (#2447). */ words?: string
  /** What the touch key does when it is held, where that is something else than a tap. */ hold?(): void
}
/** How long a thumb holds the key before it is a hold (ms). */
const HOLD_MS = 320

const KEPT = 'vw.enteredVehicle.v1'
const offers = new Map<'beside' | 'take', EnterOffer>()
let interaction: EnterOffer | null = null
const HAND = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V5a1.5 1.5 0 0 1 3 0v6-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v7-4a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-7 7c-3 0-5-1-7-4l-3-5c-1-2 1-3 2-2l3 3"/></svg>'

/** A nearby action shares the thumb slot with the wheel. A vehicle takes priority. */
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
.vw-enter-hint[hidden], .vw-enter-key[hidden], html.first :is(.vw-enter-hint, .vw-enter-key), html.map-open :is(.vw-enter-hint, .vw-enter-key) { display: none !important; }
@media (pointer: coarse) { .vw-enter-hint { top: calc(env(safe-area-inset-top, 0px) + 128px); left: calc(env(safe-area-inset-left, 0px) + 14px); } }
/* A page with no thumb cluster (play-hud.ts places the key in it): the key stands by itself at the bottom right. */
body > .vw-enter-key { position: fixed; z-index: 6; right: calc(env(safe-area-inset-right, 0px) + 80px); bottom: calc(env(safe-area-inset-bottom, 0px) + 14px); width: 56px; height: 56px; display: flex; flex-direction: column; align-items: center; justify-content: center; border-radius: 12px; border: 0; background: #2f5fd0; color: #fff; font: 600 10px/1 system-ui, sans-serif; touch-action: none; }
`

/** Whether the player has ever got into a vehicle. */
export const hasEntered = () => {
  if (done) return true
  try { return save.prefs.getItem(KEPT) === '1' } catch { return false }
}

/** Offers a vehicle to get into, or takes the offer back. Called when it changes, not every frame. */
export function offerEnter(by: 'beside' | 'take', offer: EnterOffer | null) {
  if (offer) offers.set(by, offer)
  else if (!offers.delete(by)) return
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

const current = () => offers.get('beside') ?? offers.get('take') ?? interaction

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
  const phone = phoneLine && !(offer && showHint) && !touch && !pad && input !== 'touch'
  if (offer && showHint || phone) {
    if (!hint) {
      hint = document.createElement('p')
      hint.className = 'vw-enter-hint'
      hint.setAttribute('role', 'status')
      hint.append(document.createElement('kbd'), document.createElement('span'))
    }
    const home = document.getElementById('over') ?? document.body
    if (hint.parentElement !== home) home.append(hint)
    hint.classList.toggle('to-phone', phone)
    hint.firstElementChild!.textContent = phone ? actions.glyph('phone', 'keyboard') : hand ? actions.glyph('interact', pad ? 'pad' : 'keyboard')
      : pad ? '△ / Y' : actions.glyph('vehicle', 'keyboard')
    hint.lastElementChild!.textContent = phone ? actions.spec('phone').label : words
    hint.hidden = false
  } else if (hint) hint.hidden = true
}
