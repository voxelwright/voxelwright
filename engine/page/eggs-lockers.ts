// The city's windows as lockers (#450, eggs.ts): in the first view some of the windows hold an egg, as the coin
// lockers of a station hold what was left in them. Which windows, and what each holds, is sf/lockers.json (placed by
// sf/lockers.mjs where the landing's eye sees them, on a desk and on a phone held either way); the far model lights
// them (lockers.ts says how each looks), and this file says which is which, answers the pointer and keeps what this
// visitor has opened.
//
//   new      flickers like a television left on: something is in it, not yet seen. Its words: “???”.
//   seen     a steady green lamp: opened before. Its words: what is in it. A click plays it again.
//   locked   a dim red safelight: kept until its thing is found in the city (eggs-things.ts, `find`), then new.
//
// The pointer over one lights it up and says so beside it; a click or a tap opens it (eggs.ts plays what is in it). A
// key in the first view's corner, by the credits, counts what has been opened of how many there are, and opens the
// lockers as a grid: one square a locker, lit as its window is, which shows where its window is or plays it. The
// grid's last square is in no window of the city (`last`): chosen, it opens its own field under the grid.
//
// What has been opened and found is kept in this browser (the save, save.ts), and a browser that keeps nothing starts
// afresh each time. Fetched with eggs.ts, once the park is shown.
import type { View } from './march.ts'
import { LOCKED, NEW, SEEN, header, table, type Key, type State } from './lockers.ts'
import { CARD, COUNT, TIP, cell, dress } from './eggs-look.ts'
import { save } from './save.ts'

/** A locker as sf/lockers.json has it: its egg, its window, where its glass is (cells); for one kept until it is found, what finds it in the city and a word of where. */
export interface Locker { egg: string; key: Key; at: readonly [number, number, number]; find?: string; hint?: string }

export interface LockersNeeds {
  canvas: HTMLCanvasElement
  view(): View
  /** Whether the first view is up as it opened: nobody on the way in, the eye where it arrived. */
  still(): boolean
  /** The far model's table (far.ts `lockers`, `lockerHeader`). */
  far: { lockers(words: Uint32Array<ArrayBuffer>): void; lockerHeader(words: Uint32Array<ArrayBuffer>): void }
  /** Where the lockers' key, card and words go: the first view's own layer. */
  layer: HTMLElement
  /** The corner the key stands in (first.ts `corner`), or null for the layer itself; false where the page has a key of its own (`show`, `found`, `total`, `onTally`), and none is made. */
  corner: HTMLElement | null | false
  /** What an egg is called, once it has been seen. */
  title(egg: string): string
  /** Starts an egg (eggs.ts `act`). */
  open(egg: string): void
  /** The egg in no window, always the grid's last, new until chosen and counted with the rest: `panel` is what it opens under the grid. */
  last: { egg: string; title: string; panel: { element: HTMLElement; show(): void; hide(): void } }
  /** Where the page's folder is: sf/lockers.json is eggs/lockers.json there. */
  base: string
}

/** Where what this visitor has opened and found is kept. */
const KEPT = 'village.sf.lockers'
/** How near the pointer must be to a window's glass to be over it (px): at least this, more where the window is bigger. */
const NEAR = { fine: 9, coarse: 22 }
/** How long the words stay after a tap (ms), and after a locker shown from the grid. */
const TAP_WORDS = 2600, SHOWN_WORDS = 4200

export function lockers(o: LockersNeeds) {
  const touch = matchMedia('(pointer: coarse)')
  let list: Locker[] = []
  const state: State[] = []
  // ── What this visitor has opened, and the lockers found in the city ──
  const kept = (() => { try { const k = JSON.parse(save.prefs.getItem(KEPT) ?? '{}'); return { seen: new Set<string>(k.seen ?? []), found: new Set<string>(k.found ?? []) } } catch { return { seen: new Set<string>(), found: new Set<string>() } } })()
  const keep = () => { try { save.prefs.setItem(KEPT, JSON.stringify({ seen: [...kept.seen], found: [...kept.found] })) } catch { /* a browser that keeps nothing: afresh next time */ } }
  const stateOf = (l: Locker): State => (l.find && !kept.found.has(l.find) ? LOCKED : kept.seen.has(l.egg) ? SEEN : NEW)
  const NAMES: Record<State, 'new' | 'seen' | 'locked'> = { [NEW]: 'new', [SEEN]: 'seen', [LOCKED]: 'locked' }
  const opened = () => list.filter((l, i) => state[i] === SEEN).length + (kept.seen.has(o.last.egg) ? 1 : 0)
  const total = () => list.length + 1

  // ── The far model's table: laid again whenever a locker's state changes ──
  const lay = () => {
    list.forEach((l, i) => { state[i] = stateOf(l) })
    const { words, left } = table(list.map((l, i) => ({ key: l.key, state: state[i], slot: i })))
    for (const i of left) console.warn(`lockers: no room for ${list[i].egg}'s window`)
    o.far.lockers(words)
    // (The table's header was written over with it: written again at once, or the lockers blinked out for a frame.)
    lastHead = ''
    head()
    tally()
  }

  // ── Where each is on the page ──
  const rect = () => o.canvas.getBoundingClientRect()
  /** A locker's glass on the page (client px) and how tall its storey is there, or null behind the eye. */
  const onPage = (i: number) => {
    const p = list[i].at, v = o.view(), r = rect(), d = [p[0] - v.eye[0], p[1] - v.eye[1], p[2] - v.eye[2]], far = d[0] * v.forward[0] + d[1] * v.forward[1] + d[2] * v.forward[2]
    if (far <= 1) return null
    const x = (d[0] * v.right[0] + d[1] * v.right[1] + d[2] * v.right[2]) / (v.tanHalf * (r.width / r.height) * far), y = (d[0] * v.up[0] + d[1] * v.up[1] + d[2] * v.up[2]) / (v.tanHalf * far)
    // (A storey is about 3.1 m, 31 cells: how tall it is on the page.)
    return { x: r.left + ((x + 1) / 2) * r.width, y: r.top + ((1 - y) / 2) * r.height, tall: ((31 / far / v.tanHalf) * r.height) / 2 }
  }
  /** The locker whose window is under a point of the page, the nearest within reach; null for none. */
  const at = (x: number, y: number): number | null => {
    if (!o.still() || !shownTo) return null
    const least = touch.matches ? NEAR.coarse : NEAR.fine
    let best: number | null = null, nearest = Infinity
    for (let i = 0; i < list.length; i++) {
      const p = onPage(i)
      if (!p) continue
      const d = Math.hypot(x - p.x, y - p.y)
      if (d <= Math.max(least, p.tall * 0.55) && d < nearest) { nearest = d; best = i }
    }
    return best
  }

  // ── The words beside a window ──
  const tip = document.createElement('div')
  tip.id = 'egg-tip'
  tip.className = 'vx-craft-display'
  dress(tip)
  tip.setAttribute('role', 'status')
  tip.innerHTML = TIP
  o.layer.append(tip)
  const [tipLight, tipTitle, tipLine] = [tip.querySelector('i')!, tip.querySelector('b')!, tip.querySelector('span')!]
  const verb = () => (touch.matches ? 'Tap' : 'Click')
  /** What the words say of a locker: its title and its line. */
  const wordsOf = (i: number, reveal: string | null): [string, string] => {
    const l = list[i], s = state[i]
    if (reveal !== null) return [o.title(l.egg), reveal]
    if (s === LOCKED) return ['Locked', l.hint ? `Find it in the city: ${l.hint}` : 'Find it somewhere in the city, then come back to watch it.']
    if (s === SEEN) return [o.title(l.egg), `${verb()} to play it again.`]
    return ['???', `What’s on in there? ${verb()} to find out.`]
  }
  /** The words over the window (under it where there is no room over it), kept inside the page. */
  const place = (i: number) => {
    const p = onPage(i)
    if (!p) return
    const w = tip.offsetWidth, h = tip.offsetHeight, gap = Math.max(10, p.tall * 0.6)
    const x = Math.min(innerWidth - w - 12, Math.max(12, p.x - w / 2))
    const y = p.y - gap - h < 12 ? p.y + gap : p.y - gap - h
    tip.style.setProperty('--x', `${Math.round(x)}px`)
    tip.style.setProperty('--y', `${Math.round(y)}px`)
  }

  // ── The pointer over a window, and a window opened ──
  /** The locker under the pointer, lit up and its words beside it. */
  let hot: number | null = null
  /** A locker held lit with its words for a while: one opened or tapped, or shown from the grid; and what its words say then. */
  let held: { i: number; until: number; reveal: string | null } | null = null
  /** The one just opened, and how bright its flash is still (0 to 1). */
  let flashing: number | null = null, flash = 0
  /** What the words are about now (null: none shown), and what they said. */
  let said: number | null = null, saidText = ''
  const hold = (i: number, ms: number, reveal: string | null = null) => { held = { i, until: performance.now() + ms, reveal } }
  const hover = (i: number | null) => {
    hot = i
    // (Another window under the pointer takes the words from one held.)
    if (i !== null && held && held.i !== i) held = null
  }
  /** The words of the locker held, else the one under the pointer; said again only as they change, and moved with it. */
  const words = () => {
    const i = held?.i ?? hot
    if (i === null || !shownTo) { if (said !== null) { said = null; tip.classList.remove('up') } return }
    const s = NAMES[state[i]], [title, line] = wordsOf(i, held?.i === i ? held.reveal : null), text = `${s}|${title}|${line}`
    if (said !== i || saidText !== text) {
      said = i
      saidText = text
      tipLight.dataset.state = s
      tip.dataset.state = s
      tipTitle.textContent = title
      tipLine.textContent = line
      tip.classList.add('up')
    }
    place(i)
  }
  const open = (i: number) => {
    const l = list[i]
    if (state[i] === LOCKED) return hold(i, TAP_WORDS)
    flashing = i
    flash = 1
    if (state[i] === NEW) {
      kept.seen.add(l.egg)
      keep()
      lay()
      bump()
      const n = opened()
      hold(i, TAP_WORDS + 800, n === total() ? `Found! That was the last of all ${n}.` : `Found! ${n} of ${total()} opened.`)
    } else if (touch.matches) hold(i, TAP_WORDS)
    o.open(l.egg)
  }
  /** A thing used in the city (eggs-things.ts): what it finds is unlocked, and new. */
  const find = (thing: string) => {
    if (kept.found.has(thing) || !list.some((l) => l.find === thing)) return 0
    kept.found.add(thing)
    keep()
    lay()
    return list.filter((l) => l.find === thing).length
  }

  /** The key in the corner hops: one more has been opened. */
  const bump = () => {
    if (!count) return
    count.classList.remove('more')
    void count.offsetWidth
    count.classList.add('more')
  }

  // ── The key in the corner, and the lockers as a grid ──
  const count = o.corner === false ? null : document.createElement('button')
  if (count) {
    count.type = 'button'
    count.className = 'vx-craft-key egg-count'
    count.setAttribute('popovertarget', 'egg-windows')
    count.setAttribute('aria-expanded', 'false')
    count.hidden = true
    count.innerHTML = COUNT
    const surface = document.createElement('span')
    dress(surface)
    surface.append(count)
    ;(o.corner || o.layer).append(surface)
  }
  const card = document.createElement('div')
  card.id = 'egg-windows'
  card.className = 'vx-craft-cheeks'
  dress(card)
  card.popover = 'auto'
  card.setAttribute('aria-label', 'The windows that hold something')
  card.innerHTML = CARD
  const told = card.querySelector<HTMLElement>('.told')!, grid = card.querySelector<HTMLElement>('.egg-windows')!
  card.querySelector('.egg-scroll')!.append(o.last.panel.element)
  o.layer.append(card)
  card.addEventListener('toggle', (e) => {
    const open = (e as ToggleEvent).newState === 'open'
    count?.setAttribute('aria-expanded', String(open))
    if (!open) o.last.panel.hide()
  })
  /** Called whenever what `found` or `total` says changes. */
  let onTally: (() => void) | null = null, tallied = ''
  const tally = () => {
    const n = opened(), all = total()
    if (count) {
      count.hidden = !list.length
      count.querySelector('.n')!.textContent = String(n)
      count.querySelector('.of')!.textContent = `/${all}`
      count.querySelector('i')!.dataset.state = n === all ? 'seen' : 'new'
      count.setAttribute('aria-label', `Lit windows: ${n} of ${all} opened`)
      count.title = `${n} of ${all} windows opened`
    }
    told.textContent = n === all ? `Some of the city’s windows hold something. You have opened all ${all}.` : `Some of the city’s windows hold something: ${all} of them. You have opened ${n}.`
    const last: State = kept.seen.has(o.last.egg) ? SEEN : NEW
    grid.replaceChildren(
      ...list.map((l, i) => {
        const s = state[i]
        const b = square(s, s === SEEN ? `${o.title(l.egg)}: play` : s === LOCKED ? 'Locked: find it in the city' : 'Something new: show me its window', o.title(l.egg))
        b.dataset.slot = String(i)
        return b
      }),
      square(last, last === SEEN ? `${o.last.title}: enter a link` : 'Something new: open it', o.last.title),
    )
    grid.lastElementChild!.setAttribute('data-last', '')
    if (tallied !== `${n}/${all}`) { tallied = `${n}/${all}`; onTally?.() }
  }
  /** One square of the grid, lit by its state; its title is said once seen. */
  const square = (s: State, label: string, title: string) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'vx-craft-key'
    b.innerHTML = cell(NAMES[s])
    b.setAttribute('aria-label', label)
    b.title = s === SEEN ? title : s === LOCKED ? 'Locked' : '???'
    return b
  }
  /** The last square chosen: its panel under the grid, the card kept open. */
  const openLast = () => {
    o.last.panel.show()
    if (kept.seen.has(o.last.egg)) return
    kept.seen.add(o.last.egg)
    keep()
    tally()
    bump()
  }
  // From the grid: a window seen plays; a new or locked one is shown where it is, lit up with its words, to be opened there.
  grid.addEventListener('click', (e) => {
    if ((e.target as Element).closest('button[data-last]')) return openLast()
    const b = (e.target as Element).closest<HTMLButtonElement>('button[data-slot]')
    if (!b) return
    const i = Number(b.dataset.slot)
    card.hidePopover()
    // (Chosen again while its window is shown: opened, for whoever cannot point at it.)
    if (state[i] === SEEN || (state[i] === NEW && held?.i === i)) open(i)
    else hold(i, SHOWN_WORDS)
  })

  const show = () => { if (!card.matches(':popover-open')) card.showPopover() }

  // ── Every frame: how far they are shown, the header, the words where the window is ──
  /** Whether they are to be shown (the first view up), how far they are, and how far a check holds them (null: as they are). */
  let shownTo = false, shown = 0, forced: number | null = null, lastHead = ''
  /** The table's header as it is now: the one lit up, how far they are shown, the flash; written when it changes. */
  const head = () => {
    const lit = flashing ?? held?.i ?? hot, now = `${lit}:${shown.toFixed(3)}:${flash.toFixed(3)}`
    if (now !== lastHead) { lastHead = now; o.far.lockerHeader(header(lit ?? -1, shown, flash)) }
  }
  const frame = (dt: number) => {
    shownTo = o.still() && list.length > 0
    shown = forced ?? (shownTo ? Math.min(1, shown + dt / 0.6) : Math.max(0, shown - dt / 0.3))
    flash = Math.max(0, flash - dt / 0.6)
    if (!flash) flashing = null
    if (held && performance.now() > held.until) held = null
    head()
    words()
    if (count) count.hidden = !list.length || !shownTo
  }

  const ready = fetch(new URL('eggs/lockers.json', o.base)).then((r) => { if (!r.ok) throw Error(`lockers.json: ${r.status}`); return r.json() as Promise<Locker[]> }).then((l) => { list = l; lay() }).catch((e) => console.warn('the lockers did not load:', e))

  return {
    ready,
    /** The locker under a point of the page, or null. */
    at,
    hover,
    open,
    /** A thing of the city used (eggs-things.ts): how many lockers that unlocked. */
    find,
    frame,
    /** The grid opened at its last square, as its key and that square would. */
    showLast() {
      show()
      openLast()
    },
    /** The grid opened, as its key does. */
    show,
    /** How many have been opened, of how many there are (the last square among them; until lockers.json has come, only that). */
    get found() { return opened() },
    get total() { return total() },
    /** Called whenever `found` or `total` changes; for a page with a key of its own. */
    get onTally() { return onTally },
    set onTally(f: (() => void) | null) { onTally = f },
    /** The grid put away. */
    close() { if (card.matches(':popover-open')) card.hidePopover() },
    /** For the checks: each locker, its state and where it is on the page; which is lit up, and what the words say. */
    get state() {
      return {
        lockers: list.map((l, i) => ({ egg: l.egg, state: NAMES[state[i]], on: onPage(i) })),
        hot, lit: flashing ?? held?.i ?? hot, shown, opened: opened(), count: !count || count.hidden ? null : count.textContent,
        words: said !== null ? `${tipTitle.textContent} · ${tipLine.textContent}` : null,
      }
    },
    /** For the checks: holds how far they are shown (0 to 1; null: as the first view has it). */
    force(v: number | null) { forced = v },
    /** The grid and the key said again: what the eggs are called has come (the memes' titles). */
    relabel() { if (list.length) tally() },
    /** For the checks: forget what this visitor opened and found. */
    forget() { kept.seen.clear(); kept.found.clear(); keep(); lay() },
  }
}
