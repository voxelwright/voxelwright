import { actions } from "../actions.ts"
import { save } from "../save.ts"
import { cue as kitCue } from "../../kit/src/core/sound.js"
import { loadExperimentalTools } from "../hud-shell.ts"
import { radial } from "../radial.ts"
import { EXPERIMENTAL_TOOLS, NONE, TAB_HOLD_MS, TOOL_WHEEL, WEAPON_SLOTS, handleWheelKey, slotGroups, type HudMode } from "./weapons.ts"
import type { HudOptions } from "./context.ts"

/** Inventory, radial selection and input for the tool wheel and the two cycling modes. */
export function toolWheel(
  o: Pick<HudOptions, 'ui' | 'input' | 'engaged' | 'me' | 'tool' | 'tools' | 'pickTool' | 'wand' | 'experimental'>,
  mode: HudMode,
  coarse: MediaQueryList,
  held: HTMLButtonElement,
  toolkey: HTMLButtonElement,
  opening: () => void,
) {
  const root = o.ui.root, html = document.documentElement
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
  const wheelAmmo = (text: string | null) => {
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
    if (on) opening()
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
  let tabTimer: ReturnType<typeof setTimeout> | 0 = 0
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

  // Keys: toolWheel opens the wheel when held, swaps back when tapped (wheel), or goes to the next tool (context, quiet).
  const tools = mode === 'wheel' ? null : root.querySelector<HTMLElement>('.tools')
  // (realm-ui lays the bank along the bottom on a desk; here it stands in a column at the right edge.)
  // realm-ui lays the bank again when the pointer's kind changes.
  let flashUntil = 0
  const flash = () => { flashUntil = performance.now() + 1600 }
  const bindInput = () => {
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
        tabTimer = setTimeout(() => { tabTimer = 0; if (o.engaged() && o.input.live('tools')) { byHold = true; choose(true) } }, TAB_HOLD_MS)
        return true
      },
      cancel() { if (tabTimer) { clearTimeout(tabTimer); tabTimer = 0 } },
      // On foot the mouse's wheel goes through the tools (flying, it is still the speed).
      wheel(dy) { if (mode === 'wheel' || !o.me.on) return false; next(dy > 0 ? 1 : -1); flash(); return true },
    })
  }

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

  return {
    get open() { return open },
    choose(on: boolean) { byHold = false; choose(on) },
    close() { choose(false) },
    checkInput() {
      // (The wheel's keys are gone from under it, a menu or a death pushed over it: it goes too, and the world's pace with it.)
      if (open && !o.input.live('choosing')) choose(false)
    },
    bindInput,
    aimBy,
    current,
    take,
    name,
    wheelAmmo,
    remember(t: number) {
      if (t >= 0 && recent[0] !== t) { const k = recent.indexOf(t); if (k >= 0) recent.splice(k, 1); recent.unshift(t); recent.length = Math.min(recent.length, 16) }
    },
    orientBank() {
      if (tools && tools.dataset.vxWay !== 'down') { tools.dataset.vxWay = 'down'; o.ui.kit?.refresh?.(tools) }
    },
    showFlash(now: number) {
      if (tools) root.classList.toggle('flash', now < flashUntil)
    },
    setExperimental,
    get experimentalEnabled() { return experimentalEnabled },
  }
}
