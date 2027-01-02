// The emote wheel (#1968): the weapon wheel's hardware (radial.ts) with what the player can say with their body in its
// bays. Hold its key, point, let go; a tap leaves it open for a click, a number or Enter. By touch its key stands in the
// top row beside Radio: a flick, or a slide onto a bay, picks it, and a tap leaves the wheel open.
//
// What is on it is asked for each time it opens, so it is always what the loaded pack holds. With more emotes than bays
// each bay holds several, gone through in place (Q / E, the mouse's wheel).
import { actions } from '../actions.ts'
import type { Emote } from '../emotes.ts'
import type { Input } from '../input.ts'
import { BAYS, radial, type Radial } from '../radial.ts'
import { cue as kitCue } from '../../kit/src/core/sound.ts'
import { EMOTE_SVG, FLICK, handleWheelKey, pageKeys, TAB_HOLD_MS } from './weapons.ts'

/** How far the mouse goes from the middle while the picture holds it, radians of turn, and the share of it where nothing is marked. */
const REACH = 0.12, DEAD = REACH * 0.36

/** The bays' emotes: dealt round in order, so the first eight each have a bay of their own. */
export function emoteBays(emotes: readonly Emote[]): Emote[][] {
  const bays: Emote[][] = Array.from({ length: BAYS }, () => [])
  emotes.forEach((e, i) => bays[i % BAYS].push(e))
  return bays
}

export interface EmoteWheel {
  readonly open: boolean
  choose(on: boolean): void
  /** Each frame: puts the wheel away when something has taken the keys from it, and shows its touch key only while an emote could start. */
  frame(touch: boolean): void
}

export function emoteWheel(o: {
  root: HTMLElement
  input: Input
  emotes(): readonly Emote[]
  /** Whether the body is free to do one now. */
  ready(): boolean
  start(name: string): void
  /** The wheel is about to open: whatever else is over the picture goes. */
  opening(): void
}): EmoteWheel {
  const html = document.documentElement, coarse = matchMedia('(pointer: coarse)')
  let pie: Radial | null = null, bays: Emote[][] = [], shown: number[] = [], listed = ''
  let open = false, at = -1, byHold = false, since = 0, aim: [number, number] = [0, 0], leave: (() => void) | null = null
  let from: [number, number] | null = null, moved = false

  const point = (i: number) => { at = i; pie?.mark(i) }
  const paint = (i: number) => {
    const bay = bays[i]
    pie!.empty(i, bay.length === 0)
    if (bay.length) pie!.set(i, bay[shown[i]].label, bay.length > 1 ? `${shown[i] + 1}/${bay.length}` : undefined)
  }
  const step = (by: number) => {
    let i = at < 0 ? (by > 0 ? -1 : 0) : at
    for (let k = 0; k < BAYS; k++) { i = (i + by + BAYS) % BAYS; if (bays[i].length) break }
    point(i)
  }
  const cycle = (by: number) => {
    if (at < 0) step(1)
    const n = bays[at]?.length ?? 0
    if (n < 2) return
    shown[at] = (shown[at] + by + n) % n
    paint(at)
  }
  /** Builds the wheel anew when the pack's emotes are not the ones it was built for. */
  const build = (emotes: readonly Emote[]) => {
    const now = emotes.map((e) => `${e.name}\n${e.label}`).join('\n')
    if (pie && now === listed) return
    listed = now
    pie?.el.remove()
    bays = emoteBays(emotes)
    shown = bays.map(() => 0)
    pie = radial(bays.map((b) => b[0]?.label ?? ''), 'Choose an emote', { idle: 'Emotes', thing: 'emote', onCycle: cycle })
    pie.el.classList.add('wheel', 'emotes')
    o.root.append(pie.el)
    bays.forEach((_, i) => paint(i))
    bind(pie)
  }
  const close = (pick = false) => {
    if (!open) return
    const chosen = pick && at >= 0 ? bays[at][shown[at]] : undefined
    open = false; at = -1
    pie!.show(false)
    for (const el of [o.root, html]) el.classList.remove('choosing')
    leave?.(); leave = null
    if (pie!.el.contains(document.activeElement)) (document.activeElement as HTMLElement).blur()
    if (chosen) o.start(chosen.name)
  }
  const aimBy = (r: number, u: number) => {
    if (!((!coarse.matches && o.input.locked) || o.input.device === 'pad') || (r === 0 && u === 0)) return
    aim = [aim[0] + r, aim[1] - u]
    const far = Math.hypot(aim[0], aim[1])
    if (far > REACH) aim = [(aim[0] * REACH) / far, (aim[1] * REACH) / far]
    if (far <= DEAD * 0.4) return
    pie!.dot([(aim[0] / REACH) * 0.94, (aim[1] / REACH) * 0.94])
    const i = pie!.towards(aim[0], aim[1], DEAD)
    if (i !== at) point(i)
  }
  const show = (hold: boolean) => {
    if (open || !o.ready()) return
    const emotes = o.emotes()
    if (!emotes.length) return
    o.opening()
    build(emotes)
    open = true; byHold = hold; since = performance.now(); at = -1; aim = [0, 0]; from = null; moved = false
    pie!.mark(-1); pie!.keys(pageKeys(o.input.device)); pie!.dot(null); pie!.show(true)
    for (const el of [o.root, html]) el.classList.add('choosing')
    kitCue('detent')
    // The keys and the mouse are the wheel's while it is open, as they are the weapon wheel's.
    leave = o.input.push({
      name: 'choosing', solid: true, every: true,
      key: (code, e) => {
        const isPad = o.input.device === 'pad'
        // (Its own key again, after a tap left it open, puts it away. A pad's d-pad is the arrows here, and never that key.)
        if (actions.matches('emotes', code) && !(isPad && code.startsWith('Arrow'))) { e.preventDefault(); if (!e.repeat && !byHold) close(); return true }
        return handleWheelKey(code, e, {
          byHold, isPad, count: BAYS,
          hasSlot: (i) => bays[i].length > 0,
          ensureMarked: () => { if (at < 0) step(1) },
          turns: at >= 0 && bays[at].length > 1,
          point, step, cycle, close,
        })
      },
      use() { if (at >= 0 && bays[at].length) close(true); return true },
      rightClick: () => true,
      move(dx, dy) { aimBy(dx, dy); return true },
      wheel(dy) { if (at >= 0 && bays[at].length > 1) cycle(dy > 0 ? 1 : -1); else step(dy > 0 ? 1 : -1); return true },
    })
  }

  o.input.push({
    name: 'emotes',
    key(code, e) {
      if (!actions.matches('emotes', code) || e.altKey || e.ctrlKey || e.metaKey) return false
      if (!e.repeat) show(true)
      return true
    },
  })
  addEventListener('keyup', (e) => {
    if (!open || !byHold || !actions.matches('emotes', e.code)) return
    if (performance.now() - since < TAB_HOLD_MS) { byHold = false; return }
    close(at >= 0)
  })
  addEventListener('blur', () => close())
  document.addEventListener('visibilitychange', () => { if (document.hidden) close() })
  addEventListener('pointermove', (e) => {
    if (!open || e.pointerType === 'touch' || document.pointerLockElement) return
    if (!from) { from = [e.clientX, e.clientY]; return }
    if (!moved && Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 4) return
    moved = true
    const i = pie!.at(e.clientX, e.clientY)
    if (i !== at) point(i)
  })
  // A press on a bay let go over a bay picks it, by mouse and by touch. An empty bay is no choice.
  const bind = (p: Radial) => {
    const disc = p.el.querySelector<HTMLElement>('.pie')!
    let press = -1
    disc.addEventListener('pointerdown', (e) => {
      if ((e.target as Element | null)?.closest?.('.hub-arrow')) return
      e.preventDefault(); e.stopPropagation()
      press = e.pointerId
      try { disc.setPointerCapture(e.pointerId) } catch { /* a synthetic pointer */ }
      point(p.at(e.clientX, e.clientY, true))
    })
    disc.addEventListener('pointermove', (e) => { if (e.pointerId === press) { const i = p.at(e.clientX, e.clientY, true); if (i !== at) point(i) } })
    disc.addEventListener('pointerup', (e) => {
      if (e.pointerId !== press) return
      press = -1
      e.preventDefault(); e.stopPropagation()
      const i = p.at(e.clientX, e.clientY, true)
      if (i >= 0 && bays[i].length) { point(i); close(true) }
    })
    disc.addEventListener('pointercancel', () => { press = -1 })
    // (A click with no pointer is the focused bay's own, from the keyboard or a screen reader.)
    p.slots.forEach((s, i) => s.addEventListener('click', (e) => { if (e.detail === 0 && bays[i].length) { point(i); close(true) } }))
  }

  // ── The key by touch: a lens in the top row (hud.ts lensUp gives it its face) ──
  const panel = document.createElement('div'), key = document.createElement('button')
  panel.dataset.panel = 'emote-trigger'
  panel.hidden = true
  key.type = 'button'
  key.className = 'vx-button em-trig'
  key.setAttribute('aria-label', 'Emotes')
  key.innerHTML = EMOTE_SVG
  panel.append(key)
  document.body.append(panel)
  let slide: { id: number; x: number; y: number; far: boolean } | null = null
  key.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    if (open) { close(); return }
    try { key.setPointerCapture(e.pointerId) } catch { /* a synthetic pointer */ }
    slide = { id: e.pointerId, x: e.clientX, y: e.clientY, far: false }
    show(false)
  })
  key.addEventListener('pointermove', (e) => {
    if (!open || slide?.id !== e.pointerId) return
    const dx = e.clientX - slide.x, dy = e.clientY - slide.y
    if (!slide.far && Math.hypot(dx, dy) < FLICK) return
    slide.far = true
    // (A flick picks by its direction, a slide by the bay under the thumb, as on the weapon wheel.)
    const over = pie!.at(e.clientX, e.clientY, true)
    const i = over >= 0 || pie!.inHub(e.clientX, e.clientY) ? over : pie!.towards(dx, dy, FLICK)
    if (i !== at) point(i)
  })
  key.addEventListener('pointerup', (e) => {
    if (slide?.id !== e.pointerId) return
    const far = slide.far
    slide = null
    if (far) close(at >= 0)
    setTimeout(() => key.blur())
  })
  key.addEventListener('pointercancel', () => { if (slide) { slide = null; close() } })
  key.addEventListener('click', (e) => { if (e.detail === 0) { if (open) close(); else show(false) } })
  // A tap away from the disc puts the wheel away as it was.
  addEventListener('pointerdown', (e) => {
    if (open && e.pointerType === 'touch' && !pie!.el.querySelector('.pie')!.contains(e.target as Node) && !key.contains(e.target as Node)) close()
  }, true)

  return {
    get open() { return open },
    choose(on) { if (on) show(false); else close() },
    frame(touch) {
      // (Knocked down, killed, walked off: the body would refuse the choice, so the wheel goes.)
      if (open && (!o.input.live('choosing') || !o.ready())) close()
      if (open) pie!.keys(pageKeys(o.input.device))
      const hide = !touch || !o.emotes().length || (!open && !o.ready())
      if (panel.hidden !== hide) panel.hidden = hide
    },
  }
}
