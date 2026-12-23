// Who else is here on the full map (#2447): a row of them to choose from by mouse, touch, keys or a pad (they are buttons,
// so the pad's own focus walks them, input.ts), a tap on a mark, the card of the one chosen, and the route that follows
// them. Names are what someone typed: they are written as text and cut to length (people.ts `mapName`).
import { computeRoute, trackRoute } from "../gps.ts"
import { formatCompactDistance } from "../world-map-ui.ts"
import { clamp } from "./helpers.ts"
import { mapName, type MapPerson } from "./people.ts"
import type { MapShared } from "./state.ts"

/** With them, metres: the route has done its work. */
const WITH_THEM = 8
/** The route is worked out anew once they are this far from where it ends, metres, and no oftener than this, ms. */
const STRAYED = 25, REROUTE_MS = 2000
/** Someone not told of for this long has left, ms: a missed frame or two is not that. */
const LEFT_MS = 2500
/** The row and the card are written this often, ms. */
const WRITE_MS = 250

const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 21 21l-9-4.6L3 21Z" fill="currentColor" stroke="#fffaf0" stroke-width="1.6" stroke-linejoin="round"/></svg>'
const CAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="4.5" fill="currentColor" stroke="#fffaf0" stroke-width="1.4"/><path d="M8.2 10 9.4 7h5.2l1.2 3ZM8.4 16.5h7.2l-.9 2.3H9.3Z" fill="#101519"/></svg>'

export interface MapFriends {
  /** The one chosen on the full map, or null. */
  readonly picked: string | null
  pick(by: string | null, pan?: boolean): void
  /** The mark under a point of the full map (CSS px), or null: `by` null is the player's own car. */
  under(px: number, py: number): { by: string | null; name: string } | null
  /** A tap there: true if it was on a mark. */
  tap(px: number, py: number): boolean
  route(by: string): boolean
  go(by: string): void
  /** What the route card says of someone the route goes to. */
  face(by: string | undefined): { colour: string; icon: string; sub: string } | null
  /** Writes the row and the card now. */
  sync(): void
  frame(now: number, me: { x: number; z: number }): void
}

export function createMapFriends(s: MapShared): MapFriends {
  const { opts } = s
  const row = s.wmRoot.querySelector<HTMLElement>('.wm-friends')!
  const card = document.createElement('div')
  card.className = 'wm-friend-card'
  card.hidden = true
  card.setAttribute('role', 'group')
  card.innerHTML = `<div class="wm-friend-head"><span class="wm-friend-dot" aria-hidden="true"></span><div class="wm-friend-info"><div class="wm-friend-name"></div><div class="wm-friend-sub"></div></div><button class="wm-clear vx-hit-44" type="button" aria-label="Close">&times;</button></div><div class="wm-friend-acts"><button class="wm-friend-act to" type="button">Route to them</button><button class="wm-friend-act go" type="button">Go to them</button></div><p class="wm-friend-why" role="status" hidden></p>`
  s.wmSearchCard.after(card)
  const part = <T extends HTMLElement>(q: string) => card.querySelector<T>(q)!
  const dot = part('.wm-friend-dot'), nameEl = part('.wm-friend-name'), subEl = part('.wm-friend-sub'), whyEl = part('.wm-friend-why')
  const toBtn = part<HTMLButtonElement>('.to'), goBtn = part<HTMLButtonElement>('.go')
  goBtn.hidden = !opts.goTo

  let picked: string | null = null, wroteAt = -Infinity, routedAt = 0, seenAt = 0
  let from: HTMLElement | null = null
  /** The row's buttons by who they are for; the player's own car is under null. */
  const buttons = new Map<string | null, { el: HTMLButtonElement; dot: HTMLElement; name: Text; far: Text; key: string }>()
  const find = (by: string): MapPerson | null => opts.people?.().find((p) => p.by === by) ?? null
  const say = (node: { textContent: string | null }, text: string) => { if (node.textContent !== text) node.textContent = text }

  const button = (by: string | null) => {
    const had = buttons.get(by)
    if (had) return had
    const el = document.createElement('button'), mark = document.createElement('span'), far = document.createElement('span')
    el.type = 'button'; el.className = 'wm-friend'
    mark.className = 'wm-friend-dot'; mark.setAttribute('aria-hidden', 'true')
    far.className = 'wm-friend-far'
    const name = document.createTextNode(''), away = document.createTextNode('')
    far.append(away); el.append(mark, name, far)
    el.addEventListener('click', (e) => { e.stopPropagation(); if (by === null) toCar(true); else pick(by, true) })
    row.append(el)
    const made = { el, dot: mark, name, far: away, key: '' }
    buttons.set(by, made)
    return made
  }
  const write = (by: string | null, label: string, colour: string | null, riding: boolean, away: number) => {
    const b = button(by), key = `${colour}|${riding}`
    if (b.key !== key) { b.key = key; b.dot.innerHTML = riding ? CAR : ARROW; if (colour) b.el.style.setProperty('--who', colour) }
    say(b.name, label); say(b.far, formatCompactDistance(away))
    b.el.classList.toggle('on', by !== null && (by === picked || by === s.destMeta?.friend))
  }

  const sync = () => {
    const people = opts.people?.() ?? [], car = opts.myCar?.() ?? null, me = people.length || car ? opts.player() : null
    if (me) {
      for (const p of people) write(p.by, mapName(p.name), p.colour, p.riding, Math.hypot(p.x - me.x, p.z - me.z))
      if (car) write(null, 'Your car', null, true, Math.hypot(car.x - me.x, car.z - me.z))
    }
    for (const [by, b] of buttons) if (by === null ? !car : !people.some((p) => p.by === by)) { b.el.remove(); buttons.delete(by) }
    row.hidden = buttons.size === 0
    const who = picked === null ? null : find(picked)
    if (picked !== null && !who) picked = null
    // (The route's own card says the same of the one it goes to.)
    const show = !!who && !!me && s.destMeta?.friend !== who.by
    if (show) {
      const icon = who.riding ? CAR : ARROW, name = mapName(who.name, 24), why = opts.goTo?.why(who.by) ?? ''
      if (dot.dataset.of !== icon) { dot.dataset.of = icon; dot.innerHTML = icon }
      dot.style.setProperty('--who', who.colour)
      say(nameEl, name); say(subEl, `${sub(who)} · ${formatCompactDistance(Math.hypot(who.x - me.x, who.z - me.z))}`)
      card.setAttribute('aria-label', name)
      goBtn.disabled = why !== ''
      say(whyEl, why); whyEl.hidden = !why
    }
    if (card.hidden === show) card.hidden = !show
  }

  const sub = (p: MapPerson) => {
    const hood = s.nearestHood(p.x, p.z)
    return `${p.riding ? 'In a car' : 'On foot'}${hood ? ` · ${hood}` : ''}`
  }

  const look = (x: number, z: number) => {
    Object.assign(s.wmCam, { tCx: x, tCz: z, tSpan: clamp(s.wmCam.tSpan, 240, 820), vx: 0, vz: 0 })
    s.clampTargetToMap()
  }
  const pick = (by: string | null, pan = false) => {
    if (by === picked && !pan) return
    const who = by === null ? null : find(by), was = picked
    picked = who ? who.by : null
    if (who && pan) look(who.x, who.z)
    sync()
    // Someone going by keys or a pad goes on to what can be done, and back where they were from it.
    if (picked && row.contains(document.activeElement)) { from = document.activeElement as HTMLElement; if (!card.hidden) toBtn.focus({ preventScroll: true }) }
    else if (!picked && was && from?.isConnected && s.isOpen) { from.focus({ preventScroll: true }); from = null }
  }

  const toCar = (pan = false) => {
    const car = opts.myCar?.()
    if (!car) return
    pick(null)
    s.setDestination(car.x, car.z, 'Your car', { categoryLabel: 'Where you left it', neighborhood: s.nearestHood(car.x, car.z) ?? '' })
    if (pan) s.frameRouteOrPoint(car.x, car.z)
  }

  const route = (by: string): boolean => {
    const who = find(by)
    if (!who || !s.map) return false
    const me = opts.player(), name = mapName(who.name, 24)
    if (Math.hypot(who.x - me.x, who.z - me.z) < WITH_THEM) { opts.hud.notice(`${name} is right here`, 2600); return false }
    picked = null
    routedAt = seenAt = performance.now()
    s.setDestination(who.x, who.z, name, { friend: by, manualArrival: true })
    if (s.isOpen) { s.frameRouteOrPoint(who.x, who.z); sync() }
    return true
  }

  const go = (by: string) => {
    const who = find(by), goTo = opts.goTo
    if (!goTo) return
    const why = who ? goTo.why(by) : 'They have left'
    if (why) { opts.hud.notice(why, 3000); sync(); return }
    const { cx, cz, yaw, tilt, span, extrude } = s.wmCam
    picked = null
    if (s.destMeta?.friend === by) s.clearDestination()
    s.toggle(false)
    goTo.go(by, { cx, cz, yaw, tilt, span, extrude })
  }

  const under = (px: number, py: number) => {
    let best: (typeof s.fullMarks)[number] | null = null, least = 24
    for (const m of s.fullMarks) {
      const [x0, y0, x1, y1] = m.box
      const d = px >= x0 && px <= x1 && py >= y0 && py <= y1 ? 6 : Math.hypot(m.x - px, m.y - py)
      if (d < least) { least = d; best = m }
    }
    return best
  }
  const tap = (px: number, py: number) => {
    const m = s.entrySession ? null : under(px, py)
    if (!m) return false
    if (m.by === null) toCar()
    else pick(m.by)
    return true
  }

  toBtn.addEventListener('click', (e) => { e.stopPropagation(); if (picked) route(picked) })
  goBtn.addEventListener('click', (e) => { e.stopPropagation(); if (picked) go(picked) })
  part('.wm-clear').addEventListener('click', (e) => { e.stopPropagation(); pick(null) })

  /** The route goes on to where they are now: its end each frame, its way along the streets only once they have strayed from that. */
  const follow = (now: number, me: { x: number; z: number }) => {
    const by = s.destMeta?.friend
    if (!by || !s.destination || !s.route || !s.map) return
    const who = find(by)
    if (!who) {
      if (now - seenAt < LEFT_MS) return
      const name = s.destination.name
      s.clearDestination()
      opts.hud.notice(`${name} has left`, 3000)
      return
    }
    seenAt = now
    s.destination.x = who.x; s.destination.z = who.z
    if (Math.hypot(who.x - me.x, who.z - me.z) < WITH_THEM) {
      const name = s.destination.name
      s.clearDestination()
      opts.hud.notice(`You are with ${name}`, 3000)
    } else if (now - routedAt > REROUTE_MS && Math.hypot(who.x - s.route.destX, who.z - s.route.destZ) > STRAYED) {
      routedAt = s.lastRerouteAt = now
      s.route = computeRoute(s.map, me.x, me.z, who.x, who.z, s.destination.name)
      s.progress = trackRoute(s.map, s.route, me.x, me.z)
      s.gpu.setRoute(s.route)
    }
  }

  return {
    get picked() { return picked },
    pick, under, tap, route, go, sync,
    face: (by) => { const p = by ? find(by) : null; return p ? { colour: p.colour, icon: `<span class="wm-friend-dot" style="color:#101519">${p.riding ? CAR : ARROW}</span>`, sub: sub(p) } : null },
    frame(now, me) {
      follow(now, me)
      if (s.isOpen && !s.entrySession && now - wroteAt > WRITE_MS) { wroteAt = now; if (buttons.size || opts.people?.().length || opts.myCar?.()) sync() }
    },
  }
}
