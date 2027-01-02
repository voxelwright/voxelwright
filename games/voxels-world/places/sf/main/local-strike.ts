// #2969. A local tool owns one press until hit, miss or interruption. Only a
// completed solo mover step can deliver it. Sleeping walkers omit LIVE, so
// retain confirmed support for that body, never its previous running speed.
import { EVENT_BANNER_SLOT, eventBannerView, renderEventBanner, type EventBannerView } from '../../../../../engine/page/hud-shell.ts'
import type { Input, Mode } from '../../../../../engine/page/input.ts'
import type { Core } from '../../../../../engine/page/main/types.ts'
import { passiveMode } from '../../../../../engine/page/passive.ts'
import { BODY, type Me } from '../../../../../engine/page/person.ts'
import { traceWorldRay } from '../../../../../engine/page/ray-hit.ts'
import type { Told } from '../../../../../engine/page/told.ts'
import { poweredStrike, SUSTAINED_MASS } from '../../../../../kits/combat/powered-strike.ts'

// Only this tool can tag a hit. The tag stays on the page, off both worker ports.
export const POWERED_STRIKE = Symbol('Powered Strike')
export type Strike = (at: readonly [number, number, number], radius?: number, spark?: boolean, tool?: typeof POWERED_STRIKE) => void

type Live = Pick<Told['live'][number], 'id' | 'feet' | 'speed' | 'aloft'>
export interface StrikePort {
  localStrike?: Pick<ReturnType<typeof localStrike>, 'wantsStep' | 'step' | 'smash' | 'reset' | 'cancel'> & { readonly rupture?: boolean; soles?(): readonly number[] | null }
  /** Ends the pose an arrival left the player in (homecoming.ts), if they are still in it and have no phone open. */
  rise?: () => void
}

export function strikeEnabled(query: URLSearchParams, realm: string | undefined, released: boolean, shared: boolean) {
  return realm === 'sf' && !released && !shared && query.get('poweredStrike') === '1'
}

/**
 * Whether the player is out of their own hands: dead, under arrest, being put somewhere by the game, or on a trip. None of
 * them covers the strike's mode or lays the body down by itself. Asked before every step, so each ends a hold at once and
 * none can begin till it is over. A getter for each, so that leaving one out is a type error.
 */
export const outOfHand = (is: {
  readonly health: () => number
  readonly police: () => { readonly phase: string } | null | undefined
  readonly recovering: () => boolean
  readonly visiting: () => number
}) => () => is.health() <= 0 || is.police()?.phase === 'busted' || is.recovering() || is.visiting() > 0

const banner = (headline: string, detail: string, progress?: number) =>
  eventBannerView({ tone: 'mission', headline, detail, progress }, 0)
const ready = banner('Ready', 'Release', 1), released = banner('Strike', 'Released')
// Letting go of a sustained run may strike, or only end it (after a wall, or off a step). So it asks for nothing.
const running = banner('Strike', 'Running')

// One live strip in the existing desktop/phone notice stack. Keep it out
// of the timed notice queue so a long hold can't expire or evict a notice.
export function strikeHud(notices: HTMLElement, tool: ReturnType<typeof localStrike>) {
  const strip = document.createElement('div')
  strip.className = 'vx-event-banner vx-machined sm'
  // (Its casing is the page's own, without `vxGpuReady`: drawn in the world's picture it stayed there empty some frames after the words had gone.)
  Object.assign(strip.dataset, { panel: 'powered-strike', slot: EVENT_BANNER_SLOT, vxSurface: 'hardware', vxGlass: '', vxDepth: '3' })
  strip.style.cssText = 'width: 160px; max-width: 100%; padding-inline: 10px; font-variant-numeric: tabular-nums'
  strip.innerHTML = '<span class="vx-event-banner-title"></span><span class="vx-event-banner-detail" style="color:var(--vx-hw-ink)"></span>'
  const detail = strip.querySelector('.vx-event-banner-detail')!
  let shown: EventBannerView | null = null
  return (gapMs: number) => {
    const view = tool.feedback(gapMs)
    if (view === shown || (view?.fill != null && view.fill === shown?.fill)) return
    shown = view
    if (!view) {
      strip.remove()
      if (!notices.childElementCount) notices.style.top = ''
      return
    }
    // Announce the change to ready once, without reading each percentage.
    const hideNumber = view.fill !== null && view.fill < 1 ? 'true' : null
    if (detail.ariaHidden !== hideNumber) detail.ariaHidden = hideNumber
    renderEventBanner(strip, view)
    if (!strip.parentNode) notices.append(strip)
  }
}

/** How far ahead a runner is told of what they come to, in seconds at the speed they go. */
const AHEAD = 0.4
// Cells over the feet, both counted: what a body runs into (more than its legs step up, to its top), and its shoulders.
const LEGS = 5, TOP = 16, SHOULDERS: readonly [number, number] = [11, 15]
/** From the feet to the front of the body (cells), and how near that to a face is against it. */
const FRONT = BODY[0] / 2, AGAINST = 0.5
/** Slower than this (cells a second) they stand, and their way is the one they face: pressed to a wall a body only trembles. */
const STILL = 5

/**
 * What stands in the way of a runner: `reach` and `gap` of `Person.barge`. One line of columns along the way they go, as far as
 * AHEAD takes them, in the world the page has. Loose pieces, cars and people are not in it. It guesses nothing about what will give.
 */
export function wayAhead(stops: (x: number, y: number, z: number) => number, feet: readonly number[], speed: readonly number[], yaw: number) {
  const pace = Math.hypot(speed[0], speed[2]), way = pace < STILL ? [Math.sin(yaw), 0, -Math.cos(yaw)] : [speed[0], 0, speed[2]]
  const floor = Math.floor(feet[1] + 0.5), from = [feet[0], floor, feet[2]]
  const face = (far: number, low: number, high: number) => traceWorldRay(from, way, far, {
    worldKind(x, _y, z) { for (let up = low; up <= high; up++) if (stops(x, floor + up, z)) return 1; return 0 },
  })?.dist ?? null
  const far = FRONT + Math.max(AGAINST, pace * AHEAD), gap = face(far, ...SHOULDERS)
  // (Only what is lower or higher than the shoulders, and nearer.)
  const most = gap ?? far, low = face(most, LEGS, SHOULDERS[0] - 1), high = face(low ?? most, SHOULDERS[1] + 1, TOP), first = high ?? low ?? gap
  // (Who stands at a wall that holds has no time to it: the figure stands too, and does not go on throwing its weight.)
  return { gap, reach: first === null || pace < STILL ? null : first <= FRONT + AGAINST ? 0 : (first - FRONT) / pace }
}

export function localStrike(
  controls: Pick<Input, 'push' | 'live' | 'movementBlocked'>, me: Me,
  core: Pick<Core, 'world_kind' | 'world_stops'>,
  strike: Strike,
  blocked: () => boolean,
  rise?: () => void,
  /** Whether the walls they run through tear open round them, and not only as wide as they are (`?rupture=1`). */
  rupture = false,
) {
  const advance = poweredStrike({
    world_kind: (x, y, z) => core.world_kind(x, y, z),
    world_stops: (x, y, z) => core.world_stops?.(x, y, z) ?? 0,
    bodies_blast(x, y, z, radius) { strike([x, y, z], radius, false, POWERED_STRIKE); return 0 },
  })
  let leave: (() => void) | null = null
  // The run they are in (`Person.barge`): which one, what they broke in it, and seconds of the world since. Of a break no frame has shown yet: -1.
  let run = 0, broke = 0, since: number | null = null
  let grounded = 0, owner = 0, pressed = false, pending = false, thrown = 0
  let result: { id: number; view: EventBannerView; leftMs: number; shown: boolean } | null = null
  const cancel = () => {
    result = null
    owner = 0
    pending = pressed = false
    advance(0, false, null, true)
  }
  const allowed = (phone = false) => {
    if (!leave || !controls.live(mode.name) || controls.movementBlocked || !me.on || !me.id || me.isDown ||
      me.aloft && !advance.carried() || me.jet.on || me.canopy || me.swim.wet || me.carEntryPose || me.carry || me.emoting) return false
    const d = me.doings
    return !d.out && !d.down && !d.rising && !d.vaulting && (phone || !d.phone) && !passiveMode()?.passive && !blocked()
  }
  // Gamepad triggers route holds only to 'fighting'. An unmatched click
  // (including one begun with another tool) must never start a gesture.
  const mode: Mode = {
    name: 'fighting', keepHeld: true, cancel,
    pointerDown() {
      // Whoever has just arrived is found reading their phone till they set off. To strike is to set off.
      if (!owner && me.doings.phone && allowed(true)) rise?.()
      if (!owner && allowed()) { result = null; owner = me.id; thrown = me.thrown; pending = pressed = true }
      return true
    },
    pointerUp(covered) {
      pressed = false
      // (Not let go of. What covers it may be gone again before the next step, and that one would strike.)
      if (covered) cancel()
      return true
    },
    use: () => true,
  }
  // (A short loss of footing may keep a sustained run, but not once they jumped or were hit.)
  const lost = () => owner !== me.id || !allowed() || advance.carried() && me.thrown !== thrown
  // (Through a step down too, while no strength is sent: a vault begun in it would end the hold.)
  me.powered = () => !!owner && pressed && advance.carried()
  if (rupture) me.barging = {
    // (Whose down is not the world's any more has left the run, before the step that ends the hold is heard.)
    on: () => !!owner && pressed && advance.carried() && !lost() && !me.feet?.frame,
    look(dt, feet, speed, yaw) {
      if (since !== null) since = since < 0 ? 0 : since + dt
      return { run, ...wayAhead((x, y, z) => core.world_stops?.(x, y, z) ?? 0, feet, speed, yaw), broke, since }
    },
  }
  const wantsStep = () => {
    if (owner && lost()) cancel()
    return !!owner
  }
  return {
    tool: { name: 'Powered Strike', use: () => null },
    rupture,
    /** Where they stand in the world, for the dust to leave them seen. Null aboard something. */
    soles() {
      const feet = me.feet
      return feet && !feet.frame ? feet.at : null
    },
    feedback(gapMs: number) {
      // Only the brief result ages on HUD frames. Neither the hold nor
      // the contact window advances until the mover replies.
      if (result) {
        if (result.shown) result.leftMs -= gapMs
        result.shown = true
        if (result.leftMs <= 0 || result.id !== me.id || !allowed()) result = null
        return result?.view ?? null
      }
      if (!owner || lost()) return null
      // Steady from the first step of it until the answer that ends it says what letting go did.
      if (advance.carried()) return running
      if (!pressed) return released
      const charge = advance.charge() ?? 0
      if (charge === 1) return ready
      const percent = Math.min(99, Math.round(charge * 100))
      return banner('Charging', `${percent}%`, percent / 100)
    },
    pick(selected: boolean) {
      cancel()
      if (!selected) { leave?.(); leave = null; return }
      if (leave) return
      const pop = controls.push(mode)
      // Both devices report a release on interruption. Cancel before the
      // next mover reply, including a touch cancelled by the browser.
      const abort = new AbortController()
      addEventListener('pointercancel', cancel, { capture: true, signal: abort.signal })
      addEventListener('gamepaddisconnected', cancel, { signal: abort.signal })
      leave = () => { pop(); abort.abort() }
    },
    cancel,
    reset() { grounded = 0; cancel() },
    wantsStep,
    /** What the next step alone is to be told of a sustained run. Asked as that step goes out, so an exit since the last reply counts. */
    smash: () => pressed && advance.sustained() && wantsStep() && !me.aloft ? { id: owner, mass: SUSTAINED_MASS, ...(rupture ? { rupture } : {}) } : null,
    /** `smashed`: what the walker itself went through in that step, told only with a step that was given the strength. `footless`: `Answer.footless`. */
    step(dt: number, rows: readonly Live[], smashed?: number, footless?: number) {
      const live = rows.find(row => row.id === me.id)
      if (live) grounded = live.feet > 0 && !live.aloft ? live.id : 0
      if (!wantsStep()) return
      const feet = me.feet
      // Only a walker told without footing, not one who flies or is not told of, may be on a step down.
      const aloft = grounded !== owner
      if (!feet || feet.frame || aloft && (!advance.carried() || !live || live.aloft)) return cancel()
      if (dt === 0) return
      const runner = { at: feet.at, yaw: feet.yaw, speed: live?.speed ?? 0, smashed, aloft, footless }
      // The first down sample arms without adding time. Replay it even
      // when the button already came up between two physics replies.
      if (pending && !pressed) advance(dt, true, runner)
      pending = false
      const ran = advance.carried(), event = advance(dt, pressed, runner)
      if (!ran && advance.carried()) { run++; broke = 0; since = null }
      else if (ran && smashed) { broke += smashed; since = -1 }
      if (!event) return
      cancel()
      // (A run that went through has shown it. It is no second strike.)
      if (event.outcome !== 'cancelled' && event.outcome !== 'through') {
        const missed = event.outcome === 'miss'
        result = { id: me.id, view: banner('Strike', missed ? 'Missed' : 'Contact'), leftMs: missed ? 900 : 450, shown: false }
      }
    },
  }
}
