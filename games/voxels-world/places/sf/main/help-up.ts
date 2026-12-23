// Helping somebody up in a shared city (#2447): beside whoever lies there knocked out (knocked-out.ts), the key that gets
// into a car is held for three seconds, bent down to them. This page only says whom it helps, with every telling of
// where it is (person.ts `tends`, page/act.ts `h`); whether it is so, since when and when it is done, the world says
// (engine/rules/help.mjs), of whoever lies there, to everybody. So what is shown here is what the world has: who is
// helping whom, and how far they are.
//
// It stops by the key let go of, by walking off, by being hurt, and whenever the world no longer has it so. Then the
// key has to go down anew. A car has the key when it is the nearer of the two (`nearer`, page/hud-enter.ts).
import { actions } from '../../../../../engine/page/actions.ts'
import { ENTER_REACH, enterOffered, enterRank, offerHelp } from '../../../../../engine/page/hud-enter.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Fallen } from '../../../../../engine/page/presence.ts'
import { HELPS, LONG, reaches } from '../../../../../engine/rules/help.mjs'

/** The world has to say within this long that it is so, or it is given up (seconds): the line may be a slow one. */
const UNHEARD = 3
/** A foot put somewhere else for this long is walking off (seconds). One that was already on its way as the key went down has to rest first. */
const WALKS = 0.25
/** How much further it may come to be while it goes on (cells), and how much nearer another has to lie to be meant instead. */
const GIVES = 4, NEARER = 3
/** Held this long past the end the key may be let go of: the world has counted as far, and its word is on its way (seconds). */
const OWED = 1.5
/** What a car has to be nearer than, where somebody lies there but is not looked at (cells): any that is looked at is. */
const ASIDE = 40

/** How far a helping hand is, as a thin line that fills: the same for both of them, by the world's clock. */
export function handBar(): { readonly el: HTMLElement; /** `since`: when it began, ms on the world's clock; none hides it. `now`: that clock, seconds. */ show(since: number | undefined, now: number): void } {
  const el = document.createElement('i'), full = document.createElement('b')
  el.className = 'hand-bar'
  el.hidden = true
  el.append(full)
  let was = -1
  return {
    el,
    show(since, now) {
      el.hidden = since === undefined
      const part = since === undefined ? 0 : Math.round(Math.max(0, Math.min(1, (now * 1000 - since) / HELPS)) * 100)
      if (part === was) return
      was = part
      full.style.setProperty('width', `${part}%`)
    },
  }
}

export interface HelpUp {
  /** Whom this page's person is helping up, by the name the world knows them by. */
  readonly helping: string | null
  /** What a car must be nearer than to have the key (cells, as page/hud-enter.ts `enterRank` counts them). */
  readonly nearer: number
  frame(dt: number): void
  dispose(): void
}

export function helpUp(o: {
  readonly me: Pick<Me, 'on' | 'feet' | 'out' | 'isDown' | 'tends' | 'carEntryPose' | 'canopy'>
  readonly far: Pick<Link, 'me' | 'live' | 'clock'>
  readonly controls: Pick<Input, 'push' | 'press' | 'held' | 'hold' | 'stick' | 'device'>
  /** Whoever lies there and can be helped up (presence.ts), and what somebody is called. */
  readonly fallen: () => readonly Fallen[]
  readonly named: (by: string) => string
  /** Whether a cell of the world is, as this page has it. */
  readonly solid: (x: number, y: number, z: number) => boolean
  /** Which way the eye looks, radians round from north. */
  readonly looks: () => number
  readonly health: () => number
  /** Whether they are about the street with their hands free: no seat, no menu, no map over it. */
  readonly free: () => boolean
}): HelpUp {
  const { me, controls } = o
  const panel = document.createElement('div'), line = document.createElement('span'), bar = handBar()
  panel.id = 'help-up'
  panel.setAttribute('role', 'status')
  panel.hidden = true
  panel.append(line, bar.el)
  document.body.append(panel)

  /** Whom they could help now, and how far they are from it as a car is counted. */
  let beside: Fallen | null = null, nearer = Infinity
  let layer: (() => void) | null = null, layerIs = ''
  /** Whom they help: for how long by this page's own clock, whether the world has said so, how much health they have had, and how long a foot has gone elsewhere (null: not yet at rest). */
  let at: { by: string; been: number; heard: boolean; health: number; walked: number | null } | null = null
  /** The thumb is on the touch key. */
  let thumb = false

  const vehicle = () => actions.codeOf('vehicle')
  const walks = () => (['moveForward', 'moveBack', 'moveLeft', 'moveRight'] as const).some((a) => actions.held(controls, a)) || Math.hypot(controls.stick[0], controls.stick[1]) > 0.4
  const say = (words: string) => { if (line.textContent !== words) line.textContent = words; panel.hidden = !words }
  const wear = (name: '' | 'help' | 'helping') => {
    if (layerIs === name) return
    layer?.(); layer = null; layerIs = name
    if (name === 'help') layer = controls.push({ name, keepHeld: true, key(code, e) { if (!actions.matches('vehicle', code)) return false; if (!e?.repeat) begin(); return true } })
    // Bent down to somebody the hands do nothing else. The head turns, and what is the page's own is still there.
    if (name === 'helping') layer = controls.push({
      name, keepHeld: true,
      key(code) { if (actions.matches('jump', code)) { stop(); return true } return actions.matches('vehicle', code) },
      use: () => true, pointerDown: () => true, rightClick: () => true, wheel: () => true, zoom: () => true,
    })
  }
  const stop = () => {
    if (!at) return
    at = null; me.tends = null
    // (The key that began it is not for whatever is offered next.)
    if (thumb) { thumb = false; controls.hold(vehicle(), false) }
    wear('')
  }
  const begin = () => {
    if (at || !beside) return
    at = { by: beside.by, been: 0, heard: false, health: o.health(), walked: walks() ? null : 0 }
    // (A trigger held as they bend down is let go of.)
    controls.press?.(false)
    me.tends = { by: beside.by, at: beside.at, yaw: beside.yaw }
    wear('helping')
  }
  /** By touch the key is held as long as the thumb is on it. */
  const touch = { down() { if (thumb) return; thumb = true; controls.hold(vehicle(), true); begin() }, up() { if (!thumb) return; thumb = false; controls.hold(vehicle(), false) } }

  const able = () => o.far.live && me.on && !me.out && !me.isDown && !me.canopy && !me.carEntryPose && !!me.feet && o.free()
  /** Goes on with it for a frame. Whether it does. */
  const goesOn = (dt: number, list: readonly Fallen[]) => {
    const h = at!, lies = list.find((f) => f.by === h.by), feet = me.feet
    if (!able() || !lies || !feet || reaches(feet.at, lies.at, lies.yaw, o.solid, GIVES) === null) return false
    const mine = lies.help.by === o.far.me, health = o.health()
    if (health < h.health - 0.01) return false
    h.health = health; h.been += dt
    if (mine) h.heard = true
    else if (h.heard || lies.help.by !== undefined || h.been > UNHEARD) return false
    const since = mine ? o.far.clock() - lies.help.since! / 1000 : 0, over = since >= HELPS / 1000 && since < HELPS / 1000 + OWED
    if (!over && !actions.held(controls, 'vehicle')) return false
    if (!walks()) h.walked = 0
    else if (h.walked !== null && (h.walked += dt) > WALKS) return false
    me.tends = { by: lies.by, at: lies.at, yaw: lies.yaw }
    say(`Helping ${lies.name || 'them'} up`)
    bar.show(mine ? lies.help.since : undefined, o.far.clock())
    return true
  }
  /** Who of them is meant: the nearest, as a car is, and one who is not looked at after all that are. */
  const looksFor = (list: readonly Fallen[]) => {
    const was = beside?.by, feet = me.feet!.at, yaw = o.looks()
    beside = null; nearer = Infinity
    for (const f of list) {
      if (reaches(feet, f.at, f.yaw, o.solid) === null) continue
      const rank = enterRank(feet, Math.sin(yaw), -Math.cos(yaw), { x: f.at[0], y: f.at[1], z: f.at[2], fx: Math.sin(f.yaw), fz: -Math.cos(f.yaw), halfLong: LONG, halfWide: 2 }) ?? ENTER_REACH + ASIDE
      const counts = rank - (f.by === was ? NEARER : 0)
      if (counts < nearer) { nearer = counts; beside = f }
    }
  }
  return {
    get helping() { return at?.by ?? null },
    get nearer() { return at ? -Infinity : nearer },
    frame(dt) {
      const list = o.fallen()
      if (at) { if (goesOn(dt, list)) return; stop() }
      bar.show(undefined, 0)
      beside = null; nearer = Infinity
      if (list.length && able()) looksFor(list)
      const f = beside as Fallen | null, by = f?.help.by, taken = by !== undefined && by !== o.far.me
      const mine = !!f && !taken && !enterOffered()
      wear(mine ? 'help' : '')
      offerHelp(mine ? touch : null)
      const name = f?.name || 'them', device = controls.device
      say(!f ? '' : taken ? `${o.named(by) || 'Somebody'} is helping ${name} up` : mine ? `Hold ${device === 'touch' ? 'Help' : actions.glyph('vehicle', device === 'pad' ? 'pad' : 'keyboard')} to help ${name} up` : '')
    },
    dispose() { stop(); wear(''); offerHelp(null); panel.remove() },
  }
}
