// The wheel of realms (#264): a key shows the realms this server keeps round a ring, home among them, each by
// its name and the last picture this browser had of it; the one the portal's key leads to is marked. Picking one
// selects it and opens a window to it at once; one entry hands over to making a new realm from words. Names and
// what a realm is about are text someone or their model wrote: shown as text, never as markup.
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import type { Listed, Realms } from './realms.ts'
import { getActiveAppHsm } from '../runtime/app-hsm.ts'

export interface Wheel {
  readonly open: boolean
  /** Shows the wheel, or puts it away. */
  toggle(): Promise<void>
  /** What is on it now, in order: realms by id, and `+` for a new one. */
  readonly entries: readonly string[]
  /** Picks an entry as a click on it would. */
  pick(id: string): void
  /** The last picture of a realm kept by this browser (a data address), or null. */
  shot(id: string): string | null
  /** What taking the last picture cost this thread, ms. */
  readonly cost: number
}

const STYLE = `
[data-panel="wheel"] { position: fixed; inset: 0; display: none; align-items: center; justify-content: center; background: rgba(8, 10, 14, .55); pointer-events: auto; font: 500 14px system-ui, sans-serif; color: #fff; z-index: 30 }
[data-panel="wheel"].on { display: flex }
[data-panel="wheel"] .ring { position: relative; width: min(84vmin, 560px); height: min(84vmin, 560px) }
[data-panel="wheel"] button { position: absolute; width: 22%; aspect-ratio: 1; margin: -11%; border-radius: 50%; border: 3px solid rgba(255, 255, 255, .25); background: #2a2f3a center / cover; color: #fff; font: inherit; cursor: pointer; padding: 0; overflow: visible; transition: transform .12s, border-color .12s }
[data-panel="wheel"] button.at, [data-panel="wheel"] button:hover { transform: scale(1.14); border-color: #fff }
[data-panel="wheel"] button.selected { border-color: #ffd98a; box-shadow: 0 0 0 3px rgba(255, 217, 138, .35) }
[data-panel="wheel"] button .name { position: absolute; left: 50%; top: 104%; transform: translateX(-50%); white-space: nowrap; max-width: 180%; overflow: hidden; text-overflow: ellipsis; text-shadow: 0 1px 3px #000; font-weight: 600 }
[data-panel="wheel"] button .when { position: absolute; left: 50%; top: calc(104% + 1.35em); transform: translateX(-50%); white-space: nowrap; font-size: 12px; opacity: .75; text-shadow: 0 1px 3px #000; font-weight: 500 }
[data-panel="wheel"] button .key { position: absolute; left: -6px; top: -6px; width: 22px; height: 22px; line-height: 22px; border-radius: 50%; background: rgba(0, 0, 0, .7); font-size: 12px }
[data-panel="wheel"] button .here { position: absolute; right: -4px; top: -4px; padding: 1px 6px; border-radius: 9px; background: #ffd98a; color: #1b1b1b; font-size: 11px; font-weight: 700 }
[data-panel="wheel"] button.new { background: rgba(255, 255, 255, .12); font-size: 34px; line-height: 1 }
[data-panel="wheel"] button.new .name, [data-panel="wheel"] button.new .key { font-size: 14px; line-height: normal }
[data-panel="wheel"] button.new .key { font-size: 12px; line-height: 22px }
[data-panel="wheel"] .middle { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 46%; text-align: center; text-shadow: 0 1px 3px #000 }
[data-panel="wheel"] .middle b { display: block; font-size: 18px; margin-bottom: 6px }
[data-panel="wheel"] .middle span { display: block; opacity: .85; max-height: 5.2em; overflow: hidden }
[data-panel="wheel"] .middle i { display: block; margin-top: 8px; opacity: .6; font-style: normal; font-size: 12px }
`
/** When something was, as a person would say it: the time of day if it was today, else the day too. Two realms of one name are told apart by it, under each name. */
const ago = (at: number) => { const d = new Date(at), time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === new Date().toDateString() ? `today ${time}` : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}` }
/** The most realms round the ring: nine have a number key; the tenth place is the new one's. */
const MOST = 9

export function wheel(o: {
  hud: Hud
  input: Input
  realms: Realms
  canvas: HTMLCanvasElement
  /** Opens a window to a realm, in place of whatever window is open. */
  lead(id: string): void
  /** Hands over to making a new realm from words. */
  create(): void
}): Wheel {
  const panel = o.hud.panel('wheel'), style = document.createElement('style')
  style.textContent = STYLE
  document.head.append(style)
  const ring = document.createElement('div'), middle = document.createElement('div')
  ring.className = 'ring'; middle.className = 'middle'
  panel.append(ring)
  let open = false, entries: string[] = [], listed: Listed[] = [], at = 0, leave: (() => void) | null = null, cost = 0

  // The last picture of each realm: the page's own, made small every few seconds while it is there, kept by this browser.
  const small = document.createElement('canvas')
  small.width = 192; small.height = 108
  const shot = (id: string) => { try { return localStorage.getItem(`village.realm.shot.${id}`) } catch { return null } }
  const to = small.getContext('2d', { willReadFrequently: true })!
  const keep = () => {
    // Right after the page has drawn, the picture is the canvas's own. It is made small off this thread (reading
    // the canvas here took 12 to 17 ms, a frame lost each time), and what is left to do here is a few thousand pixels.
    requestAnimationFrame(() => {
      if (open || document.hidden) return
      const began = performance.now(), where = o.realms.here
      void createImageBitmap(o.canvas, { resizeWidth: small.width, resizeHeight: small.height, resizeQuality: 'low' }).then((picture) => {
        const then = performance.now()
        try {
          to.drawImage(picture, 0, 0)
          picture.close()
          // A picture that is all one dark colour is no picture (the page had not drawn yet).
          const d = to.getImageData(0, 0, small.width, small.height).data
          let lit = 0
          for (let i = 0; i < d.length; i += 64) if (d[i] + d[i + 1] + d[i + 2] > 60) lit++
          if (lit > 40 && where === o.realms.here) localStorage.setItem(`village.realm.shot.${where}`, small.toDataURL('image/jpeg', 0.7))
        } catch { /* a browser that keeps nothing: there is then no picture */ }
        cost += performance.now() - then
      }, () => { /* a canvas that cannot be read: no picture */ })
      cost = performance.now() - began
    })
  }
  // Soon after the page is somewhere, and then now and again: a picture a minute old is still that place.
  let kept = '', took = '', since = 0
  setInterval(() => { const now = performance.now(), here = o.realms.here; if (here !== kept) { kept = here; since = now } else if (now - since > (shot(here) && took === here ? 60_000 : 4000)) { since = now; took = here; keep() } }, 1000)

  const say = (r: Listed | null) => {
    middle.replaceChildren()
    const name = document.createElement('b'), about = document.createElement('span'), how = document.createElement('i')
    name.textContent = r ? r.name || (r.home ? 'Home' : r.id) : 'A new realm'
    about.textContent = r ? r.about || (r.home ? 'Where you start.' : '') : 'Say what it is, and it is made.'
    if (r && !r.home && r.made) about.textContent = `${about.textContent ? `${about.textContent} ` : ''}(made ${ago(r.made)})`
    how.textContent = r ? (r.id === o.realms.here ? 'You are here' : 'Enter or a click opens a portal to it') : 'Enter or a click starts it'
    middle.append(name, about, how)
  }
  const mark = () => { ring.querySelectorAll('button').forEach((b, i) => b.classList.toggle('at', i === at)); say(listed.find((r) => r.id === entries[at]) ?? null) }
  const pick = (id: string) => {
    hide()
    if (id === '+') return o.create()
    if (id !== 'home') o.realms.selected = id
    if (id === o.realms.here) return o.hud.notice('You are there already', 3000)
    o.lead(id)
  }
  const show = async () => {
    try { listed = await o.realms.list() } catch { return o.hud.notice('The realms could not be listed', 4000) }
    // Home first, then the selected one, then the rest, the newest made first.
    const order = [...listed].sort((a, b) => Number(b.home) - Number(a.home) || Number(b.id === o.realms.selected) - Number(a.id === o.realms.selected) || (b.made ?? 0) - (a.made ?? 0)).slice(0, MOST)
    entries = [...order.map((r) => r.id), '+']
    ring.replaceChildren(middle)
    entries.forEach((id, i) => {
      const r = order[i], b = document.createElement('button'), turn = (i / entries.length) * Math.PI * 2 - Math.PI / 2
      b.type = 'button'
      b.style.left = `${50 + 40 * Math.cos(turn)}%`; b.style.top = `${50 + 40 * Math.sin(turn)}%`
      const name = document.createElement('span'), key = document.createElement('span')
      name.className = 'name'; key.className = 'key'
      name.textContent = r ? r.name || (r.home ? 'Home' : r.id) : 'New realm'
      key.textContent = r ? String(i + 1) : '0'
      if (r && !r.home && r.made) { const when = document.createElement('span'); when.className = 'when'; when.textContent = ago(r.made); b.append(when) }
      if (r) {
        const picture = shot(r.id)
        if (picture) b.style.backgroundImage = `url("${picture}")`
        // Never seen: a colour of its own, from how it looks.
        else { const t = r.look?.tint ?? [1, 1, 1], night = r.look?.hour !== undefined && r.look.hour !== null && (r.look.hour < 6 || r.look.hour > 19); b.style.backgroundColor = `rgb(${t.map((v) => Math.round(Math.min(1, v) * (night ? 60 : 150))).join(',')})` }
        if (r.id === o.realms.selected) b.classList.add('selected')
        if (r.id === o.realms.here) { const here = document.createElement('span'); here.className = 'here'; here.textContent = 'here'; b.append(here) }
      } else { b.classList.add('new'); b.append('+') }
      b.append(name, key)
      b.onclick = () => pick(id)
      b.onmouseenter = () => { at = i; mark() }
      ring.append(b)
    })
    at = Math.max(0, entries.indexOf(o.realms.selected && o.realms.selected !== o.realms.here ? o.realms.selected : entries[0]))
    mark()
    open = true
    panel.classList.add('on')
    getActiveAppHsm().releasePointerLock('wheel')
    // Its keys: a number picks, the arrows go round, Enter picks what is marked, Escape or Tab puts it away.
    // The key that picks is not also typed: picking the new one opens a line to type on, at once, so that what is typed next goes into it.
    leave = o.input.push({ name: 'wheel', solid: true, every: true, key: (code, e) => {
      e.preventDefault()
      const digit = /^(?:Digit|Numpad)(\d)$/.exec(code)
      if (digit) { const i = digit[1] === '0' ? entries.length - 1 : Number(digit[1]) - 1; if (i < entries.length) pick(entries[i]) }
      else if (code === 'ArrowRight' || code === 'ArrowDown' || code === 'KeyD') { at = (at + 1) % entries.length; mark() }
      else if (code === 'ArrowLeft' || code === 'ArrowUp' || code === 'KeyA') { at = (at + entries.length - 1) % entries.length; mark() }
      else if (code === 'Enter' || code === 'Space') pick(entries[at])
      else if (code === 'Escape' || code === 'Tab') hide()
      return true
    } })
  }
  const hide = () => { open = false; panel.classList.remove('on'); leave?.(); leave = null }
  panel.onclick = (e) => { if (e.target === panel) hide() }
  return {
    get open() { return open },
    toggle: async () => { if (open) hide(); else await show() },
    get entries() { return entries },
    pick,
    shot,
    get cost() { return cost },
  }
}
